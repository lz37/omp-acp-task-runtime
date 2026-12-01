/**
 * Per-handle bridge between the out-of-process MCP gateway and core's scoped
 * `TaskRuntimeAgentControl`.
 *
 * The bridge is a loopback-only, token-authenticated TCP JSON-RPC server. It
 * forwards the semantic operations and never adds capabilities: every call is
 * checked against the current `grant()`, and core still authorizes each
 * operation against the live task tree.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { RpcConnection, RpcError } from "../acp/transport.ts";
import type { TaskRuntimeAgentControl, TaskRuntimeControlOperation } from "../core.ts";
import { BoundaryError, expectObject, expectString } from "../guards.ts";
import { CONTROL_OPERATIONS } from "../profile.ts";
import { parseGatewayArguments } from "./operations.ts";

/** Running bridge details handed to the gateway process. */
export interface AgentControlBridge {
	readonly url: string;
	readonly token: string;
	close(): Promise<void>;
}

export interface StartBridgeOptions {
	readonly signal?: AbortSignal;
}

function tokensEqual(expected: string, received: string): boolean {
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(received, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

async function invokeControl(
	control: TaskRuntimeAgentControl,
	operation: TaskRuntimeControlOperation,
	raw: unknown,
): Promise<unknown> {
	let invocation;
	try {
		invocation = parseGatewayArguments(operation, raw);
	} catch (error) {
		throw new RpcError(-32602, error instanceof Error ? error.message : String(error), {
			operation,
		});
	}
	try {
		switch (invocation.operation) {
			case "list":
				return await control.list();
			case "task":
				return await control.task(invocation.request);
			case "send":
				return await control.send(invocation.request);
			case "wait":
				return await control.wait(invocation.request);
			case "cancel":
				return await control.cancel(invocation.request);
			case "status":
				return await control.status(invocation.request);
		}
	} catch (error) {
		if (error instanceof RpcError) throw error;
		if (error instanceof BoundaryError) throw new RpcError(-32602, error.message);
		throw new RpcError(-32000, error instanceof Error ? error.message : String(error));
	}
}

/** Starts a loopback bridge for one live external handle. */
export async function startAgentControlBridge(
	control: TaskRuntimeAgentControl,
	options: StartBridgeOptions = {},
): Promise<AgentControlBridge> {
	const token = randomBytes(24).toString("base64url");
	const sockets = new Set<Socket>();
	let closed = false;

	const server: Server = createServer(socket => {
		if (closed) {
			socket.destroy();
			return;
		}
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		const rpc = new RpcConnection(socket, socket);
		let authenticated = false;
		const requireAuth = (): void => {
			if (!authenticated) throw new RpcError(-32001, "Agent-control bridge: authenticate first.");
		};

		rpc.handleRequest("auth", params => {
			const request = expectObject(params, "auth");
			const received = expectString(request.token, "auth.token");
			if (!tokensEqual(token, received)) throw new RpcError(-32001, "Agent-control bridge: invalid token.");
			authenticated = true;
			return { ok: true };
		});
		rpc.handleRequest("grant", () => {
			requireAuth();
			return control.grant();
		});
		for (const operation of CONTROL_OPERATIONS) {
			rpc.handleRequest(operation, params => {
				requireAuth();
				const grant = control.grant();
				if (!grant.operations.includes(operation)) {
					throw new RpcError(-32003, `Agent-control operation "${operation}" is not granted.`);
				}
				return invokeControl(control, operation, params);
			});
		}
	});

	const listening = Promise.withResolvers<{ port: number }>();
	server.once("error", error => listening.reject(error));
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		if (typeof address === "string" || address === null) {
			listening.reject(new Error("Agent-control bridge did not bind a TCP port."));
			return;
		}
		listening.resolve({ port: address.port });
	});
	let port: number;
	try {
		port = (await listening.promise).port;
	} catch (error) {
		server.close();
		throw error;
	}

	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		for (const socket of sockets) socket.destroy();
		sockets.clear();
		const done = Promise.withResolvers<void>();
		server.close(() => done.resolve());
		await done.promise;
	};

	const onAbort = () => {
		void close();
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });
	if (options.signal?.aborted) void close();

	return {
		url: `127.0.0.1:${port}`,
		token,
		close: async () => {
			options.signal?.removeEventListener("abort", onAbort);
			await close();
		},
	};
}
