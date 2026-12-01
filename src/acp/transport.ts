/**
 * Newline-delimited JSON-RPC 2.0 transport for ACP stdio.
 *
 * Intentionally small: correlated requests, notifications, inbound requests, and a
 * single close signal. No retries, no reconnect — an ACP peer that dies mid-turn is
 * reported as a failure and the caller decides what to do.
 */

import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export type JsonRpcId = string | number | null;

export interface AnyRequest {
	jsonrpc: "2.0";
	id: JsonRpcId;
	method: string;
	params?: unknown;
}

export interface AnyNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

export interface ErrorResponse {
	code: number;
	message: string;
	data?: unknown;
}

export type AnyResponse = { jsonrpc: "2.0"; id: JsonRpcId } & ({ result: unknown } | { error: ErrorResponse });

export type AnyMessage = AnyRequest | AnyNotification | AnyResponse;

/** JSON-RPC error with a stable code. */
export class RpcError extends Error {
	readonly code: number;
	readonly data?: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = "RpcError";
		this.code = code;
		this.data = data;
	}

	static parseError(data?: unknown): RpcError {
		return new RpcError(-32700, "Parse error", data);
	}

	static invalidRequest(data?: unknown): RpcError {
		return new RpcError(-32600, "Invalid request", data);
	}

	static methodNotFound(method: string): RpcError {
		return new RpcError(-32601, `Method not found: ${method}`, { method });
	}

	static invalidParams(data?: unknown): RpcError {
		return new RpcError(-32602, "Invalid params", data);
	}

	static internalError(data?: unknown): RpcError {
		return new RpcError(-32603, "Internal error", data);
	}

	static authRequired(data?: unknown): RpcError {
		return new RpcError(-32000, "Authentication required", data);
	}
}

type Pending = { resolve(value: unknown): void; reject(reason: unknown): void };
type RequestHandler = (params: unknown) => unknown | Promise<unknown>;
type NotificationHandler = (params: unknown) => void | Promise<void>;

/** Correlated bi-directional JSON-RPC connection over newline-delimited JSON. */
export class RpcConnection {
	#nextId = 1;
	#pending = new Map<JsonRpcId, Pending>();
	#requestHandlers = new Map<string, RequestHandler>();
	#notificationHandlers = new Map<string, NotificationHandler[]>();
	#closed = Promise.withResolvers<undefined>();
	#abort = new AbortController();
	#lines: Interface;
	#output: Writable;
	#writeTail: Promise<void> = Promise.resolve();
	#closeError: unknown;

	constructor(input: Readable, output: Writable) {
		this.#output = output;
		this.#lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
		this.#lines.on("line", line => this.#handleLine(line));
		this.#lines.on("close", () => this.close());
		input.on("error", error => this.close(error));
		output.on("error", error => this.close(error));
	}

	/** Aborted when the transport closes. */
	get signal(): AbortSignal {
		return this.#abort.signal;
	}

	/** Resolved when the transport closes; carries the close error when abnormal. */
	get closed(): Promise<undefined> {
		return this.#closed.promise;
	}

	/** Registers a handler for an inbound request method. */
	handleRequest(method: string, handler: RequestHandler): void {
		this.#requestHandlers.set(method, handler);
	}

	/** Subscribes to an inbound notification method. */
	onNotification(method: string, handler: NotificationHandler): void {
		const list = this.#notificationHandlers.get(method);
		if (list) list.push(handler);
		else this.#notificationHandlers.set(method, [handler]);
	}

	/** Sends a correlated request. */
	request<Response>(method: string, params?: unknown): Promise<Response> {
		if (this.#abort.signal.aborted) {
			return Promise.reject(this.#closeError ?? new Error("ACP connection closed"));
		}
		const id = this.#nextId++;
		const deferred = Promise.withResolvers<unknown>();
		this.#pending.set(id, deferred);
		void this.#write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }).catch(error => {
			this.#pending.delete(id);
			deferred.reject(error);
		});
		return deferred.promise as Promise<Response>;
	}

	/** Sends a notification (no response). */
	async notify(method: string, params?: unknown): Promise<void> {
		await this.#write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
	}

	/** Closes the connection, rejecting outstanding requests. */
	close(error?: unknown): void {
		if (this.#abort.signal.aborted) return;
		this.#closeError = error;
		this.#abort.abort(error);
		for (const pending of this.#pending.values()) pending.reject(error ?? new Error("ACP connection closed"));
		this.#pending.clear();
		this.#lines.close();
		this.#closed.resolve(undefined);
	}

	#write(message: AnyMessage): Promise<void> {
		const write = this.#writeTail.then(() => {
			if (this.#abort.signal.aborted) throw this.#closeError ?? new Error("ACP connection closed");
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			this.#output.write(`${JSON.stringify(message)}\n`, error => (error ? reject(error) : resolve()));
			return promise;
		});
		this.#writeTail = write.catch(() => {});
		return write;
	}

	#handleLine(line: string): void {
		const trimmed = line.trim();
		if (trimmed.length === 0) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			this.close(RpcError.parseError({ line: trimmed.slice(0, 200) }));
			return;
		}
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed) ||
			!("jsonrpc" in parsed) ||
			parsed.jsonrpc !== "2.0"
		) {
			this.close(RpcError.invalidRequest({ line: trimmed.slice(0, 200) }));
			return;
		}
		void this.#dispatch(parsed as AnyMessage);
	}

	async #dispatch(message: AnyMessage): Promise<void> {
		if ("id" in message && !("method" in message)) {
			const pending = this.#pending.get(message.id);
			if (!pending) return;
			this.#pending.delete(message.id);
			if ("error" in message) pending.reject(new RpcError(message.error.code, message.error.message, message.error.data));
			else pending.resolve(message.result);
			return;
		}
		if (!("method" in message)) return;

		if (!("id" in message)) {
			const handlers = this.#notificationHandlers.get(message.method);
			if (!handlers) return;
			for (const handler of handlers) {
				try {
					await handler(message.params);
				} catch {
					// Notifications have no error channel; a throwing handler must not close the peer.
				}
			}
			return;
		}

		const handler = this.#requestHandlers.get(message.method);
		if (!handler) {
			await this.#respond(message.id, { error: RpcError.methodNotFound(message.method) });
			return;
		}
		try {
			const result = await handler(message.params);
			await this.#respond(message.id, { result: result ?? {} });
		} catch (error) {
			const rpcError =
				error instanceof RpcError
					? error
					: RpcError.internalError({ message: error instanceof Error ? error.message : String(error) });
			await this.#respond(message.id, { error: rpcError });
		}
	}

	async #respond(id: JsonRpcId, body: { result: unknown } | { error: RpcError }): Promise<void> {
		const payload: AnyResponse =
			"error" in body
				? {
						jsonrpc: "2.0",
						id,
						error: {
							code: body.error.code,
							message: body.error.message,
							...(body.error.data === undefined ? {} : { data: body.error.data }),
						},
					}
				: { jsonrpc: "2.0", id, result: body.result };
		try {
			await this.#write(payload);
		} catch {
			// The peer is already gone.
		}
	}
}
