/**
 * Newline-delimited JSON-RPC 2.0 transport for ACP stdio.
 *
 * Intentionally small: correlated requests, notifications, inbound requests, and a
 * single close signal. No retries, no reconnect — an ACP peer that dies mid-turn is
 * reported as a failure and the caller decides what to do.
 */

import type { Readable, Writable } from "node:stream";

/** Maximum newline-delimited frame size accepted from a peer before closing. */
export const MAX_RPC_FRAME_BYTES = 8 * 1024 * 1024;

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

function isErrorResponse(value: unknown): value is ErrorResponse {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const error = value as Record<string, unknown>;
	return typeof error.code === "number" && typeof error.message === "string";
}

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

	static frameTooLarge(maxBytes: number): RpcError {
		return new RpcError(-32600, `ACP frame exceeded ${maxBytes} bytes`, { maxFrameBytes: maxBytes });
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
	readonly #input: Readable;
	readonly #output: Writable;
	#frameParts: string[] = [];
	#frameBytes = 0;
	#writeTail: Promise<void> = Promise.resolve();
	#closeError: unknown;

	constructor(input: Readable, output: Writable) {
		this.#input = input;
		this.#output = output;
		input.setEncoding("utf8");
		input.on("data", this.#onData);
		input.on("end", this.#onEnd);
		input.on("close", this.#onEnd);
		input.on("error", this.#onInputError);
		output.on("error", this.#onOutputError);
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
		this.#frameParts.length = 0;
		this.#frameBytes = 0;
		this.#input.off("data", this.#onData);
		this.#input.off("end", this.#onEnd);
		this.#input.off("close", this.#onEnd);
		this.#input.off("error", this.#onInputError);
		this.#output.off("error", this.#onOutputError);
		this.#closed.resolve(undefined);
	}

	/** Splits UTF-8 input on newlines while bounding the partial frame before parsing. */
	#onData = (chunk: string | Buffer): void => {
		if (this.#abort.signal.aborted) return;
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
		let start = 0;
		while (start < text.length) {
			const newline = text.indexOf("\n", start);
			if (newline === -1) {
				this.#appendFrame(text.slice(start));
				return;
			}
			if (!this.#appendFrame(text.slice(start, newline))) return;
			const frame = this.#frameParts.join("");
			this.#frameParts.length = 0;
			this.#frameBytes = 0;
			this.#handleLine(frame);
			if (this.#abort.signal.aborted) return;
			start = newline + 1;
		}
	};

	#appendFrame(part: string): boolean {
		if (part.length > 0) {
			this.#frameParts.push(part);
			this.#frameBytes += Buffer.byteLength(part, "utf8");
			if (this.#frameBytes > MAX_RPC_FRAME_BYTES) {
				this.close(RpcError.frameTooLarge(MAX_RPC_FRAME_BYTES));
				return false;
			}
		}
		return true;
	}

	#onEnd = (): void => this.close();

	#onInputError = (error: Error): void => this.close(error);

	#onOutputError = (error: Error): void => this.close(error);

	#write(message: AnyMessage): Promise<void> {
		if (this.#abort.signal.aborted) {
			return Promise.reject(this.#closeError ?? new Error("ACP connection closed"));
		}
		let frame: string;
		try {
			frame = `${JSON.stringify(message)}\n`;
		} catch (error) {
			return Promise.reject(error);
		}
		if (Buffer.byteLength(frame, "utf8") > MAX_RPC_FRAME_BYTES) {
			return Promise.reject(RpcError.frameTooLarge(MAX_RPC_FRAME_BYTES));
		}
		const write = this.#writeTail.then(() => {
			if (this.#abort.signal.aborted) throw this.#closeError ?? new Error("ACP connection closed");
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			this.#output.write(frame, error => (error ? reject(error) : resolve()));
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
		void this.#dispatch(parsed as AnyMessage).catch(error => this.close(error));
	}

	async #dispatch(message: AnyMessage): Promise<void> {
		if ("id" in message && !("method" in message)) {
			const pending = this.#pending.get(message.id);
			if (!pending) return;
			// A reply must carry exactly one of `result`/`error`, and an error
			// must be a `{ code, message }` object. Anything else is malformed:
			// close so this and every other pending request settles instead of
			// dereferencing an invalid payload or leaving a request hanging.
			if (("error" in message) === ("result" in message)) {
				this.close(RpcError.invalidRequest({ id: message.id }));
				return;
			}
			if ("error" in message) {
				const error: unknown = message.error;
				if (!isErrorResponse(error)) {
					this.close(RpcError.invalidRequest({ id: message.id }));
					return;
				}
				this.#pending.delete(message.id);
				pending.reject(new RpcError(error.code, error.message, error.data));
				return;
			}
			this.#pending.delete(message.id);
			pending.resolve(message.result);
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
