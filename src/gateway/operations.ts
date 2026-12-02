/**
 * Adaptor-owned tool names and JSON schemas for the six core semantic
 * agent-control operations. Core authorizes operations; this module only maps
 * names/arguments onto them.
 */

import type {
	TaskRuntimeAgentCancelRequest,
	TaskRuntimeAgentSendRequest,
	TaskRuntimeAgentTaskRequest,
	TaskRuntimeAgentWaitRequest,
} from "../core.ts";
import { expectObject, expectString, optionalNonNegativeIntField, optionalStringField } from "../guards.ts";
import { CONTROL_OPERATIONS, type AgentControlToolNames, type ControlOperation } from "../profile.ts";

/** Parsed, typed invocation sent across the gateway bridge. */
export type GatewayInvocation =
	| { readonly operation: "list" }
	| { readonly operation: "task"; readonly request: TaskRuntimeAgentTaskRequest }
	| { readonly operation: "send"; readonly request: TaskRuntimeAgentSendRequest }
	| { readonly operation: "wait"; readonly request: TaskRuntimeAgentWaitRequest }
	| { readonly operation: "cancel"; readonly request: TaskRuntimeAgentCancelRequest }
	| { readonly operation: "status"; readonly request: { readonly agentId: string } };

/** One MCP tool exposed by the gateway. */
export interface GatewayToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Readonly<Record<string, unknown>>;
	readonly operation: ControlOperation;
}

function nonEmpty(object: Record<string, unknown>, key: string, label: string): string {
	const value = expectString(object[key], `${label}.${key}`);
	if (value.trim().length === 0) throw new Error(`${label}.${key} must be a non-empty string`);
	return value;
}

/** Parses and validates one tool-call argument object for the given operation. */
export function parseGatewayArguments(operation: ControlOperation, args: unknown): GatewayInvocation {
	const object =
		args === undefined || args === null ? {} : expectObject(args, `tools/call ${operation} arguments`);
	switch (operation) {
		case "list":
			return { operation: "list" };
		case "task": {
			const agent = nonEmpty(object, "agent", "arguments");
			const task = nonEmpty(object, "task", "arguments");
			const name = optionalStringField(object, "name", "arguments");
			const context = optionalStringField(object, "context", "arguments");
			return {
				operation: "task",
				request: {
					agent,
					task,
					...(name === undefined ? {} : { name }),
					...(context === undefined ? {} : { context }),
				},
			};
		}
		case "send": {
			const agentId = nonEmpty(object, "agentId", "arguments");
			const message = nonEmpty(object, "message", "arguments");
			const mode = optionalStringField(object, "mode", "arguments");
			if (mode !== undefined && mode !== "steer" && mode !== "aside" && mode !== "followUp") {
				throw new Error('arguments.mode must be "steer", "aside", or "followUp"');
			}
			return {
				operation: "send",
				request: { agentId, message, ...(mode === undefined ? {} : { mode }) },
			};
		}
		case "wait": {
			// Core reads only the caller's own mailbox; naming another agent is
			// rejected, so the gateway never offers or forwards an agent id.
			const from = optionalStringField(object, "from", "arguments");
			const timeoutMs = optionalNonNegativeIntField(object, "timeoutMs", "arguments");
			return {
				operation: "wait",
				request: {
					...(from === undefined ? {} : { from }),
					...(timeoutMs === undefined ? {} : { timeoutMs }),
				},
			};
		}
		case "cancel": {
			const agentId = nonEmpty(object, "agentId", "arguments");
			const reason = optionalStringField(object, "reason", "arguments");
			return {
				operation: "cancel",
				request: { agentId, ...(reason === undefined ? {} : { reason }) },
			};
		}
		case "status": {
			const agentId = nonEmpty(object, "agentId", "arguments");
			return { operation: "status", request: { agentId } };
		}
	}
}

const STRING: Readonly<Record<string, unknown>> = { type: "string" };

const SCHEMAS: Record<ControlOperation, Readonly<Record<string, unknown>>> = {
	list: { type: "object", properties: {}, additionalProperties: false },
	task: {
		type: "object",
		properties: {
			agent: { ...STRING, description: "Native OMP agent name to spawn." },
			task: { ...STRING, description: "Task text for the spawned agent." },
			name: { ...STRING, description: "Optional stable agent id." },
			context: { ...STRING, description: "Optional shared context, sent as plain task text." },
		},
		required: ["agent", "task"],
		additionalProperties: false,
	},
	send: {
		type: "object",
		properties: {
			agentId: { ...STRING, description: "Scoped agent to message." },
			message: { ...STRING, description: "Message body." },
			mode: {
				type: "string",
				enum: ["steer", "aside", "followUp"],
				description: "Optional delivery mode; absent lets OMP choose from the recipient's state.",
			},
		},
		required: ["agentId", "message"],
		additionalProperties: false,
	},
	wait: {
		type: "object",
		properties: {
			from: { ...STRING, description: "Only accept a message from this agent id." },
			timeoutMs: { type: "integer", minimum: 0, maximum: 300000 },
		},
		additionalProperties: false,
	},
	cancel: {
		type: "object",
		properties: {
			agentId: { ...STRING, description: "Scoped agent to cancel." },
			reason: { ...STRING, description: "Optional diagnostic reason recorded by core." },
		},
		required: ["agentId"],
		additionalProperties: false,
	},
	status: {
		type: "object",
		properties: { agentId: { ...STRING, description: "Scoped agent to inspect." } },
		required: ["agentId"],
		additionalProperties: false,
	},
};

const DESCRIPTIONS: Record<ControlOperation, string> = {
	list: "List OMP agents in the caller's authorized task tree.",
	task: "Spawn a native OMP agent in the caller's task tree (core applies depth and cycle guards).",
	send: "Message an OMP agent in the caller's task tree through OMP's IRC bus.",
	wait: "Wait on the caller's own mailbox for a scoped OMP message with a bounded timeout.",
	cancel: "Cancel a scoped OMP descendant agent.",
	status: "Report status for a scoped OMP agent.",
};

/** Builds the tool definitions for the given resolved names, in stable order. */
export function buildGatewayTools(names: AgentControlToolNames): GatewayToolDefinition[] {
	return CONTROL_OPERATIONS.map(operation => ({
		name: names[operation],
		description: DESCRIPTIONS[operation],
		inputSchema: SCHEMAS[operation],
		operation,
	}));
}
