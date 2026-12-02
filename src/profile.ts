/**
 * `task.runtimes.<profile>.options` for the thin ACP runtime.
 *
 * Core validates the profile envelope (`type`, `defaultModel`, `options`) and
 * passes `options` through untouched. This module validates the adaptor-owned
 * options strictly: unknown keys are errors, never silently ignored.
 */

import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TaskRuntimeProfile } from "./core.ts";
import { AcpRuntimeError } from "./errors.ts";

export type PermissionPolicy = "reject" | "auto-allow-read" | "prompt-parent" | "allow-once" | "allow-always";

const PERMISSION_POLICIES: Record<string, true> = {
	reject: true,
	"auto-allow-read": true,
	"prompt-parent": true,
	"allow-once": true,
	"allow-always": true,
};

/** Semantic agent-control operations, in stable order. */
export const CONTROL_OPERATIONS = ["list", "task", "send", "wait", "cancel", "status"] as const;
export type ControlOperation = (typeof CONTROL_OPERATIONS)[number];

const CONTROL_OPERATION_KEYS: Record<string, true> = {
	list: true,
	task: true,
	send: true,
	wait: true,
	cancel: true,
	status: true,
};

/** Resolved adaptor-owned tool names for the six semantic operations. */
export type AgentControlToolNames = Record<ControlOperation, string>;

/** Narrow agent-control MCP gateway configuration. */
export interface AgentControlOptions {
	enabled: boolean;
	serverName: string;
	toolPrefix: string;
	toolNames: AgentControlToolNames;
	command: string;
	args: string[];
	env: Record<string, string>;
}

/** Validated launch options for one ACP process. */
export interface AcpLaunchOptions {
	command: string;
	args: string[];
	env: Record<string, string>;
	inheritEnv: false | string[];
	mode?: string;
	authMethod?: string;
	additionalDirectories: string[];
	stderrLimitBytes: number;
	cancelGraceMs: number;
	killGraceMs: number;
	agentControl: AgentControlOptions;
}

/** Validated runtime profile. */
export interface AcpProfile {
	profileId: string;
	runtimeId: string;
	defaultModel?: string;
	startupTimeoutMs: number;
	permissionPolicy: PermissionPolicy;
	options: AcpLaunchOptions;
}

/** Absolute path of the gateway entry shipped with this package. */
export const DEFAULT_GATEWAY_ENTRY = fileURLToPath(new URL("./gateway/entry.ts", import.meta.url));

/** Default tool-name prefix; each semantic operation is appended. */
export const DEFAULT_TOOL_PREFIX = "omp_agent_";

const PROFILE_OPTION_KEYS: Record<string, true> = {
	command: true,
	args: true,
	env: true,
	inheritEnv: true,
	mode: true,
	authMethod: true,
	legacySetModel: true,
	startupTimeoutMs: true,
	cancelGraceMs: true,
	killGraceMs: true,
	permissionPolicy: true,
	stderrLimitBytes: true,
	additionalDirectories: true,
	agentControl: true,
};

const AGENT_CONTROL_KEYS: Record<string, true> = {
	enabled: true,
	serverName: true,
	toolPrefix: true,
	tools: true,
	command: true,
	args: true,
	env: true,
};

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

function fail(profileId: string, message: string): never {
	throw new AcpRuntimeError("profile_invalid", `task.runtimes.${profileId}.options: ${message}`);
}

function readObject(profileId: string, value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		fail(profileId, `${label} must be an object`);
	}
	return value as Record<string, unknown>;
}

function rejectUnknown(profileId: string, raw: Record<string, unknown>, known: Record<string, true>, label: string): void {
	for (const key of Object.keys(raw)) {
		if (known[key] !== true) {
			fail(profileId, `${label}.${key} is not a supported option (known: ${Object.keys(known).join(", ")})`);
		}
	}
}

function readString(profileId: string, value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0) fail(profileId, `${label} must be a non-empty string`);
	return value;
}

function optionalString(profileId: string, raw: Record<string, unknown>, key: string): string | undefined {
	const value = raw[key];
	if (value === undefined) return undefined;
	return readString(profileId, value, key);
}

function readStringArray(profileId: string, value: unknown, label: string): string[] {
	if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
		fail(profileId, `${label} must be an array of strings`);
	}
	return value as string[];
}

function readStringRecord(profileId: string, value: unknown, label: string): Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		fail(profileId, `${label} must be an object of strings`);
	}
	const result: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry !== "string") fail(profileId, `${label}.${key} must be a string`);
		result[key] = entry;
	}
	return result;
}

function readBoolean(profileId: string, value: unknown, label: string): boolean {
	if (typeof value !== "boolean") fail(profileId, `${label} must be a boolean`);
	return value;
}

function readPositiveInt(profileId: string, value: unknown, label: string, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
		fail(profileId, `${label} must be an integer in 1..${max}`);
	}
	return value;
}

function readToolNames(
	profileId: string,
	prefix: string,
	overrides: Record<string, unknown> | undefined,
): AgentControlToolNames {
	const names = {} as AgentControlToolNames;
	for (const operation of CONTROL_OPERATIONS) {
		const override = overrides?.[operation];
		const candidate = override === undefined ? `${prefix}${operation}` : readString(profileId, override, `tools.${operation}`);
		if (!TOOL_NAME_PATTERN.test(candidate)) {
			fail(profileId, `tool name ${JSON.stringify(candidate)} must match ${TOOL_NAME_PATTERN}`);
		}
		names[operation] = candidate;
	}
	const seen = new Set<string>();
	for (const name of Object.values(names)) {
		if (seen.has(name)) fail(profileId, `duplicate agent-control tool name ${JSON.stringify(name)}`);
		seen.add(name);
	}
	return names;
}

function readAgentControl(profileId: string, value: unknown): AgentControlOptions {
	const raw = value === undefined ? {} : readObject(profileId, value, "agentControl");
	rejectUnknown(profileId, raw, AGENT_CONTROL_KEYS, "agentControl");
	const enabled = raw.enabled === undefined ? true : readBoolean(profileId, raw.enabled, "agentControl.enabled");
	const serverName =
		raw.serverName === undefined
			? "omp-agent-control"
			: readString(profileId, raw.serverName, "agentControl.serverName");
	const toolPrefix =
		raw.toolPrefix === undefined ? DEFAULT_TOOL_PREFIX : readString(profileId, raw.toolPrefix, "agentControl.toolPrefix");
	const overrides =
		raw.tools === undefined ? undefined : readObject(profileId, raw.tools, "agentControl.tools");
	if (overrides) rejectUnknown(profileId, overrides, CONTROL_OPERATION_KEYS, "agentControl.tools");
	const command =
		raw.command === undefined
			? defaultGatewayCommand()
			: readString(profileId, raw.command, "agentControl.command");
	const args = raw.args === undefined ? [DEFAULT_GATEWAY_ENTRY] : readStringArray(profileId, raw.args, "agentControl.args");
	const env = raw.env === undefined ? {} : readStringRecord(profileId, raw.env, "agentControl.env");
	return {
		enabled,
		serverName,
		toolPrefix,
		toolNames: readToolNames(profileId, toolPrefix, overrides),
		command,
		args,
		env,
	};
}

/** Default gateway command: the running Bun/Node binary when detected, else `bun` from PATH. */
export function defaultGatewayCommand(): string {
	const executable = basename(process.execPath);
	return executable === "bun" || executable === "bunx" || executable === "node" ? process.execPath : "bun";
}

/** Parses and validates one `task.runtimes.<id>` profile. */
export function parseAcpProfile(profile: TaskRuntimeProfile | undefined): AcpProfile {
	if (!profile) {
		throw new AcpRuntimeError(
			"profile_invalid",
			"ACP runtime requires a task.runtimes profile (options.command at minimum).",
		);
	}
	const profileId = profile.id;
	const raw = readObject(profileId, profile.options, "options");
	rejectUnknown(profileId, raw, PROFILE_OPTION_KEYS, "options");

	const command = readString(profileId, raw.command, "command");
	const args = raw.args === undefined ? [] : readStringArray(profileId, raw.args, "args");
	const env = raw.env === undefined ? {} : readStringRecord(profileId, raw.env, "env");

	let inheritEnv: false | string[] = false;
	if (raw.inheritEnv !== undefined) {
		if (raw.inheritEnv === true) {
			fail(
				profileId,
				"inheritEnv: true (full parent inheritance) is not supported in v1; use false or an allowlist array of parent variable names",
			);
		}
		inheritEnv =
			typeof raw.inheritEnv === "boolean"
				? false
				: readStringArray(profileId, raw.inheritEnv, "inheritEnv");
	}

	let permissionPolicy: PermissionPolicy = "reject";
	if (raw.permissionPolicy !== undefined) {
		const value = raw.permissionPolicy;
		if (typeof value !== "string" || PERMISSION_POLICIES[value] !== true) {
			fail(profileId, `permissionPolicy must be one of ${Object.keys(PERMISSION_POLICIES).join(", ")}`);
		}
		permissionPolicy = value as PermissionPolicy;
	}

	// v1 accepts only a confirmable config-option selection. The legacy
	// `session/set_model` method has no state to verify, so a peer that acked an
	// empty response could still be running its default model.
	if (raw.legacySetModel !== undefined && raw.legacySetModel !== false) {
		fail(
			profileId,
			"legacySetModel is disabled in v1: session/set_model cannot confirm the active model; use a peer with a configOptions model selector",
		);
	}
	const additionalDirectories =
		raw.additionalDirectories === undefined
			? []
			: readStringArray(profileId, raw.additionalDirectories, "additionalDirectories");
	const stderrLimitBytes =
		raw.stderrLimitBytes === undefined
			? 64 * 1024
			: readPositiveInt(profileId, raw.stderrLimitBytes, "stderrLimitBytes", 4 * 1024 * 1024);
	const cancelGraceMs =
		raw.cancelGraceMs === undefined ? 5_000 : readPositiveInt(profileId, raw.cancelGraceMs, "cancelGraceMs", 120_000);
	const killGraceMs =
		raw.killGraceMs === undefined ? 2_000 : readPositiveInt(profileId, raw.killGraceMs, "killGraceMs", 30_000);
	const startupTimeoutMs =
		raw.startupTimeoutMs === undefined
			? 15_000
			: readPositiveInt(profileId, raw.startupTimeoutMs, "startupTimeoutMs", 120_000);
	const mode = optionalString(profileId, raw, "mode");
	const authMethod = optionalString(profileId, raw, "authMethod");

	return {
		profileId,
		runtimeId: profile.runtimeId,
		...(profile.defaultModel === undefined ? {} : { defaultModel: profile.defaultModel }),
		startupTimeoutMs,
		permissionPolicy,
		options: {
			command,
			args,
			env,
			inheritEnv,
			...(mode === undefined ? {} : { mode }),
			...(authMethod === undefined ? {} : { authMethod }),
			additionalDirectories,
			stderrLimitBytes,
			cancelGraceMs,
			killGraceMs,
			agentControl: readAgentControl(profileId, raw.agentControl),
		},
	};
}

/** True when `command` resolves to an executable without invoking a shell. */
export function isCommandAvailable(command: string): boolean {
	const candidates =
		isAbsolute(command) || command.includes("/")
			? [command]
			: (process.env.PATH ?? "")
					.split(delimiter)
					.filter(part => part.length > 0)
					.map(part => join(part, command));
	for (const candidate of candidates) {
		try {
			const stat = statSync(candidate);
			if (!stat.isFile()) continue;
			accessSync(candidate, fsConstants.X_OK);
			return true;
		} catch {
			// Try the next candidate.
		}
	}
	return false;
}
