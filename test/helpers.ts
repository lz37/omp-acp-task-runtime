import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
	TaskRuntimeAgentCancelRequest,
	TaskRuntimeAgentControl,
	TaskRuntimeAgentSendRequest,
	TaskRuntimeAgentWaitRequest,
	TaskRuntimeControlOperation,
	TaskRuntime,
	TaskRuntimeEvent,
	TaskRuntimeHandle,
	TaskRuntimeHost,
} from "../src/core.ts";
import { asRecord } from "../src/guards.ts";
import { createAcpTaskRuntime } from "../src/runtime.ts";

export const ROOT = resolve(import.meta.dir, "..");
export const PEER_PATH = join(ROOT, "test/fake-acp-peer.ts");
export const GATEWAY_PATH = join(ROOT, "src/gateway/entry.ts");
export const BUN = process.execPath;
export const ALL_OPERATIONS: readonly TaskRuntimeControlOperation[] = [
	"list",
	"task",
	"send",
	"wait",
	"cancel",
	"status",
];

export interface RecordedMessage {
	readonly direction: "in" | "out";
	readonly message: Record<string, unknown>;
	readonly at: number;
}

export function makeTempDir(prefix = "omp-acp-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

export function readRecords(path: string): RecordedMessage[] {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	return text
		.split("\n")
		.filter(line => line.trim().length > 0)
		.map(line => JSON.parse(line) as RecordedMessage);
}

export function requests(records: readonly RecordedMessage[], method: string): RecordedMessage[] {
	return records.filter(entry => entry.direction === "in" && entry.message.method === method);
}

export function paramsOf(entry: RecordedMessage): Record<string, unknown> {
	return asRecord(entry.message.params) ?? {};
}

export function resultOf(entry: RecordedMessage): Record<string, unknown> {
	return asRecord(entry.message.result) ?? {};
}

export function responsesFor(records: readonly RecordedMessage[], id: unknown): RecordedMessage[] {
	return records.filter(
		entry =>
			entry.direction === "out" &&
			typeof entry.message === "object" &&
			entry.message !== null &&
			"id" in entry.message &&
			entry.message.id === id,
	);
}

export async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const gate = Promise.withResolvers<void>();
	const deadline = Date.now() + timeoutMs;
	const tick = () => {
		if (predicate()) {
			gate.resolve();
			return;
		}
		if (Date.now() > deadline) {
			gate.reject(new Error(`Timed out waiting for ${label}`));
			return;
		}
		setTimeout(tick, 20);
	};
	tick();
	return await gate.promise;
}

export interface FakeControlOptions {
	readonly operations?: readonly TaskRuntimeControlOperation[];
	readonly onTask?: (request: { readonly agent: string; readonly task: string }) => Promise<void> | void;
	readonly onSend?: (request: TaskRuntimeAgentSendRequest) => Promise<void> | void;
	readonly onWait?: (request: TaskRuntimeAgentWaitRequest) => Promise<void> | void;
	readonly onCancel?: (request: TaskRuntimeAgentCancelRequest) => Promise<void> | void;
}

export function fakeControl(options: FakeControlOptions = {}): TaskRuntimeAgentControl {
	const operations = options.operations ?? ALL_OPERATIONS;
	return {
		grant: () => ({
			version: 1,
			operations: [...operations],
			scope: { rootAgentId: "Root", visibility: "task-tree", maxDepth: 4 },
		}),
		list: async () => [
			{ id: "Root", agent: "main", status: "running", running: true },
			{ id: "Remote", agent: "remote", parentId: "Root", status: "running", running: true },
		],
		task: async request => {
			await options.onTask?.(request);
			if (request.agent === "cycle") throw new Error("cycle rejected by core: not a native OMP agent");
			if (request.agent === "deep") throw new Error("agent_task depth limit reached (4)");
			return { id: "Child", agent: request.agent, status: "spawned" as const };
		},
		send: async request => {
			await options.onSend?.(request);
			if (request.agentId === "outside") throw new Error("outside this external runtime's task tree");
			return { outcome: "injected" as const };
		},
		wait: async request => {
			await options.onWait?.(request ?? {});
			return { timedOut: true };
		},
		cancel: async request => {
			await options.onCancel?.(request);
			return { status: "cancelled", message: `cancelled ${request.agentId}` };
		},
		status: async request => ({
			id: request.agentId,
			agent: "remote",
			status: "idle" as const,
			running: false,
		}),
	};
}

export interface TestHost {
	readonly host: TaskRuntimeHost;
	readonly events: TaskRuntimeEvent[];
	readonly controller: AbortController;
}

export function createTestHost(
	control: TaskRuntimeAgentControl,
	cwd: string,
	onEvent?: (event: TaskRuntimeEvent) => void,
	artifactsDir?: string,
): TestHost {
	const controller = new AbortController();
	const events: TaskRuntimeEvent[] = [];
	const host: TaskRuntimeHost = {
		agentId: "Remote",
		agentName: "remote",
		cwd,
		taskDepth: 0,
		runtimeId: "acp",
		profileId: "agy",
		...(artifactsDir === undefined ? {} : { artifactsDir }),
		signal: controller.signal,
		emit: event => {
			events.push(event);
			onEvent?.(event);
		},
		requestCancel: reason => controller.abort(reason),
		agents: control,
	};
	return { host, events, controller };
}

export interface SpawnedTestHandle {
	readonly runtime: TaskRuntime;
	readonly handle: TaskRuntimeHandle;
	readonly host: TaskRuntimeHost;
	readonly events: TaskRuntimeEvent[];
	readonly controller: AbortController;
}

export async function spawnTestHandle(options: {
	readonly cwd: string;
	readonly profileOptions: Record<string, unknown>;
	readonly runtimeModel?: string;
	readonly prompt?: string;
	readonly control?: TaskRuntimeAgentControl;
	readonly id?: string;
	readonly onEvent?: (event: TaskRuntimeEvent) => void;
	readonly artifactsDir?: string;
}): Promise<SpawnedTestHandle> {
	const control = options.control ?? fakeControl();
	const { host, events, controller } = createTestHost(
		control,
		options.cwd,
		options.onEvent,
		options.artifactsDir,
	);
	const runtime = createAcpTaskRuntime(options.id === undefined ? {} : { id: options.id });
	const handle = await runtime.spawn({
		agentId: "Remote",
		agentName: "remote",
		cwd: options.cwd,
		profileId: "agy",
		options: options.profileOptions,
		...(options.runtimeModel === undefined ? {} : { runtimeModel: options.runtimeModel }),
		prompt: options.prompt ?? "Do the thing.",
		signal: controller.signal,
		host,
	});
	return { runtime, handle, host, events, controller };
}

export function acpProfileOptions(
	recordPath: string,
	env: Record<string, string> = {},
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		command: BUN,
		args: [PEER_PATH],
		env: {
			FAKE_ACP_RECORD: recordPath,
			FAKE_ACP_MODELS: "gemini-3-pro,gemini-3-flash",
			...env,
		},
		permissionPolicy: "reject",
		startupTimeoutMs: 5_000,
		cancelGraceMs: 300,
		killGraceMs: 500,
		agentControl: {
			enabled: true,
			command: BUN,
			args: [GATEWAY_PATH],
			serverName: "omp-agent-control",
			toolPrefix: "omp_agent_",
		},
		...overrides,
	};
}
