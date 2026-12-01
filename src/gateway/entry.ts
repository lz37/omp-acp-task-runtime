#!/usr/bin/env bun
/**
 * Stdio MCP server for the agent-control gateway.
 *
 * Spawned by the remote ACP agent from `session/new.mcpServers`. It authenticates
 * to a per-handle loopback bridge inside OMP, then maps MCP tool calls onto the
 * semantic operations core grants. Without a bridge it advertises no tools and
 * fails every call closed.
 */

import { connect, type Socket } from "node:net";
import { RpcConnection } from "../acp/transport.ts";
import type {
	TaskRuntimeAgentControlGrant,
	TaskRuntimeControlOperation,
} from "../core.ts";
import { expectArray, expectObject, expectString, optionalNonNegativeIntField } from "../guards.ts";
import { type AgentControlToolNames, type ControlOperation } from "../profile.ts";
import { createMcpGateway, type GatewayControlClient, type McpGatewayHandler } from "./server.ts";

const VERSION = "0.1.0";
const CONTROL_OPERATIONS: readonly TaskRuntimeControlOperation[] = [
	"list",
	"task",
	"send",
	"wait",
	"cancel",
	"status",
];
const DEFAULT_PREFIX = "omp_agent_";

function isControlOperation(value: string): value is ControlOperation {
	return (CONTROL_OPERATIONS as readonly string[]).includes(value);
}

function parseGrant(value: unknown): TaskRuntimeAgentControlGrant {
	const grant = expectObject(value, "grant");
	const operations = expectArray(grant.operations, "grant.operations")
		.map(candidate => expectString(candidate, "grant.operations[]"))
		.filter(isControlOperation);
	const scope = expectObject(grant.scope, "grant.scope");
	const visibility = expectString(scope.visibility, "grant.scope.visibility");
	if (visibility !== "task-tree") throw new Error(`Unsupported agent-control visibility: ${visibility}`);
	const rootAgentId = expectString(scope.rootAgentId, "grant.scope.rootAgentId");
	const maxDepth = optionalNonNegativeIntField(scope, "maxDepth", "grant.scope") ?? 0;
	return {
		version: 1,
		operations,
		scope: { rootAgentId, visibility: "task-tree", maxDepth },
	};
}

function defaultToolNames(prefix: string): AgentControlToolNames {
	return {
		list: `${prefix}list`,
		task: `${prefix}task`,
		send: `${prefix}send`,
		wait: `${prefix}wait`,
		cancel: `${prefix}cancel`,
		status: `${prefix}status`,
	};
}

function parseToolNames(raw: string | undefined, prefix: string): AgentControlToolNames {
	if (!raw) return defaultToolNames(prefix);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("OMP_AGENT_GATEWAY_TOOL_NAMES is not valid JSON");
	}
	const object = expectObject(parsed, "OMP_AGENT_GATEWAY_TOOL_NAMES");
	const names = {} as AgentControlToolNames;
	for (const operation of CONTROL_OPERATIONS) {
		names[operation] = expectString(object[operation], `tool names.${operation}`);
	}
	return names;
}

interface ParsedBridgeEndpoint {
	readonly host: string;
	readonly port: number;
}

function parseEndpoint(raw: string): ParsedBridgeEndpoint {
	const withoutScheme = raw.startsWith("tcp://") ? raw.slice("tcp://".length) : raw;
	const separator = withoutScheme.lastIndexOf(":");
	if (separator <= 0) throw new Error(`Invalid OMP_AGENT_GATEWAY_URL: ${raw}`);
	const host = withoutScheme.slice(0, separator);
	const port = Number.parseInt(withoutScheme.slice(separator + 1), 10);
	if (!Number.isInteger(port) || port <= 0 || port > 65535) {
		throw new Error(`Invalid OMP_AGENT_GATEWAY_URL port: ${raw}`);
	}
	if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
		throw new Error(`Agent-control bridge must be loopback, received ${host}`);
	}
	return { host, port };
}

/** Bridge-backed control client used by the gateway process. */
class BridgeControlClient implements GatewayControlClient {
	#endpoint: ParsedBridgeEndpoint | undefined;
	#token: string | undefined;
	#rpc: RpcConnection | undefined;
	#socket: Socket | undefined;
	#connectError: Error | undefined;
	#closed = false;

	constructor(endpoint: ParsedBridgeEndpoint | undefined, token: string | undefined) {
		this.#endpoint = endpoint;
		this.#token = token;
		if (!endpoint || !token) {
			this.#connectError = new Error(
				"Core agent-control host unavailable: OMP_AGENT_GATEWAY_URL/OMP_AGENT_GATEWAY_TOKEN are not set.",
			);
		}
	}

	async #ensure(): Promise<RpcConnection> {
		if (this.#closed) throw new Error("Agent-control gateway is closed.");
		if (this.#rpc) return this.#rpc;
		if (this.#connectError) throw this.#connectError;
		const endpoint = this.#endpoint;
		const token = this.#token;
		if (!endpoint || !token) throw new Error("Core agent-control host unavailable.");
		const socket = connect({ host: endpoint.host, port: endpoint.port });
		this.#socket = socket;
		const connected = Promise.withResolvers<void>();
		socket.once("connect", () => connected.resolve());
		socket.once("error", error => connected.reject(error));
		await connected.promise;
		const rpc = new RpcConnection(socket, socket);
		await rpc.request("auth", { token });
		this.#rpc = rpc;
		return rpc;
	}

	async grant(): Promise<TaskRuntimeAgentControlGrant> {
		const rpc = await this.#ensure();
		return parseGrant(await rpc.request("grant"));
	}

	async invoke(operation: ControlOperation, params: unknown): Promise<unknown> {
		const rpc = await this.#ensure();
		return rpc.request(operation, params ?? {});
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#rpc?.close(new Error("Agent-control gateway closed."));
		this.#socket?.destroy();
	}
}

interface GatewayEnv {
	readonly url?: string;
	readonly token?: string;
	readonly serverName: string;
	readonly toolPrefix: string;
	readonly toolNames?: string;
}

function readEnv(env: NodeJS.ProcessEnv): GatewayEnv {
	const serverName = env.OMP_AGENT_GATEWAY_SERVER_NAME?.trim() || "omp-agent-control";
	const toolPrefix = env.OMP_AGENT_GATEWAY_TOOL_PREFIX?.trim() || DEFAULT_PREFIX;
	return {
		url: env.OMP_AGENT_GATEWAY_URL?.trim() || undefined,
		token: env.OMP_AGENT_GATEWAY_TOKEN?.trim() || undefined,
		serverName,
		toolPrefix,
		toolNames: env.OMP_AGENT_GATEWAY_TOOL_NAMES,
	};
}

function createHandler(env: NodeJS.ProcessEnv): { handler: McpGatewayHandler; client: BridgeControlClient } {
	const parsed = readEnv(env);
	const endpoint = parsed.url ? parseEndpoint(parsed.url) : undefined;
	const client = new BridgeControlClient(endpoint, parsed.token);
	const toolNames = parseToolNames(parsed.toolNames, parsed.toolPrefix);
	const handler = createMcpGateway({
		client,
		serverName: parsed.serverName,
		version: VERSION,
		toolNames,
	});
	return { handler, client };
}

/** Starts the stdio MCP server. Exported for tests. */
export function startGateway(env: NodeJS.ProcessEnv = process.env): { close(): void } {
	const { handler, client } = createHandler(env);
	const rpc = new RpcConnection(process.stdin, process.stdout);
	rpc.handleRequest("initialize", params => handler("initialize", params));
	rpc.handleRequest("ping", params => handler("ping", params));
	rpc.handleRequest("tools/list", params => handler("tools/list", params));
	rpc.handleRequest("tools/call", params => handler("tools/call", params));
	const close = () => {
		client.close();
		rpc.close(new Error("Gateway closed."));
	};
	void rpc.closed.then(close);
	process.once("SIGTERM", () => {
		close();
		process.exit(0);
	});
	process.once("SIGINT", () => {
		close();
		process.exit(0);
	});
	return { close };
}

startGateway();
