/**
 * Transport-agnostic MCP handler for the agent-control gateway.
 *
 * Tool exposure is limited to the operations core currently grants. Core still
 * authorizes every invocation; this layer only maps MCP names/arguments and
 * fails closed when the control host is unavailable.
 */

import { RpcError } from "../acp/transport.ts";
import type { TaskRuntimeAgentControlGrant } from "../core.ts";
import { expectObject, expectString } from "../guards.ts";
import type { AgentControlToolNames, ControlOperation } from "../profile.ts";
import { buildGatewayTools, parseGatewayArguments } from "./operations.ts";

/** Client side of the bridge used by the gateway process. */
export interface GatewayControlClient {
	grant(): Promise<TaskRuntimeAgentControlGrant>;
	invoke(operation: ControlOperation, params: unknown): Promise<unknown>;
}

/** Gateway construction options. */
export interface McpGatewayOptions {
	readonly client: GatewayControlClient;
	readonly serverName: string;
	readonly version: string;
	readonly toolNames: AgentControlToolNames;
}

export type McpGatewayHandler = (method: string, params: unknown) => Promise<unknown>;

function textResult(text: string, isError = false): Record<string, unknown> {
	return {
		content: [{ type: "text", text }],
		...(isError ? { isError: true } : {}),
	};
}

function stringifyResult(result: unknown): string {
	if (typeof result === "string") return result;
	if (result === undefined) return "null";
	return JSON.stringify(result, null, 2);
}

/** Builds the MCP method dispatcher. */
export function createMcpGateway(options: McpGatewayOptions): McpGatewayHandler {
	const tools = buildGatewayTools(options.toolNames);
	const byName = new Map(tools.map(tool => [tool.name, tool]));

	return async (method, params) => {
		switch (method) {
			case "initialize": {
				let protocolVersion = "2025-06-18";
				try {
					const request = expectObject(params, "initialize");
					const requested = request.protocolVersion;
					if (typeof requested === "string" && requested.length > 0) protocolVersion = requested;
				} catch {
					// Fall back to the supported version.
				}
				return {
					protocolVersion,
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: options.serverName, version: options.version },
				};
			}
			case "ping":
				return {};
			case "tools/list": {
				try {
					const grant = await options.client.grant();
					const granted = new Set(grant.operations);
					return { tools: tools.filter(tool => granted.has(tool.operation)) };
				} catch {
					// Fail closed: without a grant, advertise nothing.
					return { tools: [] };
				}
			}
			case "tools/call": {
				let name: string;
				let args: unknown;
				try {
					const request = expectObject(params, "tools/call");
					name = expectString(request.name, "tools/call.name");
					args = request.arguments;
				} catch (error) {
					return textResult(error instanceof Error ? error.message : String(error), true);
				}
				const tool = byName.get(name);
				if (!tool) throw new RpcError(-32602, `Unknown tool: ${name}`);
				try {
					const grant = await options.client.grant();
					if (!grant.operations.includes(tool.operation)) {
						return textResult(`Agent-control operation "${tool.operation}" is not granted.`, true);
					}
					const invocation = parseGatewayArguments(tool.operation, args);
					const result =
						invocation.operation === "list"
							? await options.client.invoke("list", undefined)
							: await options.client.invoke(invocation.operation, invocation.request);
					return textResult(stringifyResult(result));
				} catch (error) {
					return textResult(error instanceof Error ? error.message : String(error), true);
				}
			}
			default:
				throw RpcError.methodNotFound(method);
		}
	};
}
