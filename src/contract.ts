/**
 * Integration contract mirror for the OMP core external-task-runtime API.
 *
 * INTEGRATION POINT
 * -----------------
 * The core PR (`feat/external-task-runtime`) is not merged into the OMP checkout this
 * repository was written against, so these declarations mirror the frozen design at
 * `tmp/agy-external-task-runtime-design.md` §A/§B rather than importing core types.
 *
 * When the core API lands, this file MUST be replaced by type-only imports from
 * `@oh-my-pi/pi-coding-agent` (or the task-runtime subpath core publishes). The runtime
 * implementation deliberately depends on nothing else from core, so the replacement is
 * a compile-time change only. See README "Core API requirement".
 */

/** Who owns the agent's system prompt, tools and history. */
export type PromptOwnership = "omp" | "remote";

/** How an agent's model is selected. */
export type ModelSelection = "omp-registry" | "runtime-selector" | "none";

/** Honest delivery semantics for a message that arrives during a running turn. */
export type SteeringMode = "mid-turn" | "cancel-and-prompt" | "queue-next-turn" | "none";

/** Whether a parked external agent can be revived. */
export type ResumeMode = "in-memory" | "persisted-session" | "none";

/** How completely a runtime reports token usage/cost. */
export type UsageReporting = "full" | "partial" | "none";

/** How structured output is obtained. */
export type StructuredOutput = "native-tool" | "post-hoc-parse" | "none";

/** Workspace isolation semantics declared by a runtime. */
export type WorkspaceIsolation = "cooperative-cwd" | "remote-managed" | "none";

/** Read-only enforcement semantics declared by a runtime. */
export type ReadOnlyEnforcement = "omp-tools" | "runtime-mode" | "none";

/**
 * Static capability flags for a task runtime. A remote-owned runtime MUST declare
 * `promptOwnership: "remote"` and `structuredOutput: "none"` unless it genuinely
 * implements the OMP contract.
 */
export interface TaskRuntimeCapabilities {
	promptOwnership: PromptOwnership;
	modelSelection: ModelSelection;
	streamingProgress: boolean;
	toolActivity: boolean;
	steering: SteeringMode;
	cancellation: boolean;
	resume: ResumeMode;
	usageReporting: UsageReporting;
	structuredOutput: StructuredOutput;
	workspaceIsolation: WorkspaceIsolation;
	readOnlyEnforcement: ReadOnlyEnforcement;
	focusableSession: boolean;
	speculativeLaunch: boolean;
}

/** Capabilities declared by this repository's thin ACP runtime. */
export const THIN_ACP_CAPABILITIES: Readonly<TaskRuntimeCapabilities> = Object.freeze({
	promptOwnership: "remote",
	modelSelection: "runtime-selector",
	streamingProgress: true,
	toolActivity: true,
	steering: "cancel-and-prompt",
	cancellation: true,
	resume: "persisted-session",
	usageReporting: "partial",
	structuredOutput: "none",
	workspaceIsolation: "cooperative-cwd",
	readOnlyEnforcement: "none",
	focusableSession: false,
	speculativeLaunch: false,
});

/** Remote token usage reported by an ACP agent. */
export interface TaskRuntimeUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	thoughtTokens?: number;
	/** USD cost reported by `usage_update`, never estimated from OMP pricing. */
	costUsd?: number;
}

/** One streaming tool activity event. */
export interface TaskRuntimeToolEvent {
	id: string;
	title: string;
	kind?: string;
	status: "pending" | "in_progress" | "completed" | "failed";
}

/** A non-text progress update (plan, mode, config). */
export interface TaskRuntimeProgress {
	kind: "plan" | "mode" | "config";
	text: string;
}

/** Sinks supplied by core for a single turn. All callbacks are optional. */
export interface TaskRuntimeSinks {
	text?(chunk: string): void;
	thought?(chunk: string): void;
	tool?(event: TaskRuntimeToolEvent): void;
	usage?(usage: TaskRuntimeUsage): void;
	progress?(progress: TaskRuntimeProgress): void;
}

/** One turn's input: the exact task prompt (and cancellation signal). */
export interface TaskRuntimeTurnInput {
	prompt: string;
	signal?: AbortSignal;
}

/** Final result of one turn, already mapped from the ACP stop reason. */
export interface TaskRuntimeTurnResult {
	output: string;
	stopReason: string;
	aborted?: boolean;
	exitCode: number;
	usage?: TaskRuntimeUsage;
	error?: string;
}

/** Delivery receipt for `write agent://<id>`-style messages. */
export interface TaskRuntimeDeliveryResult {
	delivery: "injected" | "queued" | "cancel-and-prompt" | "rejected";
	note?: string;
}

/** ACP/remote session metadata core persists for cold revival. */
export interface PersistedRuntimeBinding {
	runtimeId: string;
	profileId?: string;
	remoteSessionId?: string;
	cwd?: string;
	remoteModel?: string;
	canResume: boolean;
}

/** Result of `park()`; `null` when the runtime has nothing to persist. */
export type TaskRuntimeParkResult = PersistedRuntimeBinding | null;

/** Resolved remote model identity shown in OMP UI. */
export interface TaskRuntimeResolvedModel {
	display?: string;
	identity?: string;
	isFallback?: boolean;
}

/** A live handle for one spawned external agent. */
export interface TaskRuntimeHandle {
	readonly runtimeId: string;
	readonly profileId?: string;
	readonly capabilities: TaskRuntimeCapabilities;
	readonly isRunning: boolean;
	runTurn(input: TaskRuntimeTurnInput, sinks: TaskRuntimeSinks): Promise<TaskRuntimeTurnResult>;
	deliverMessage(
		message: { text: string },
		mode: "steer" | "aside" | "followUp",
	): Promise<TaskRuntimeDeliveryResult>;
	cancel(reason?: string): Promise<void>;
	getResolvedModel(): TaskRuntimeResolvedModel | undefined;
	getUsageSnapshot(): TaskRuntimeUsage | undefined;
	park(): Promise<TaskRuntimeParkResult>;
	dispose(): Promise<void>;
}

/** Side-effect-free preflight request. */
export interface TaskRuntimePreflightRequest {
	profileId: string;
	agentName: string;
	cwd: string;
	model?: string;
}

/** Spawn request. The assignment itself is passed to `runTurn`, not `spawn`. */
export interface TaskRuntimeSpawnRequest {
	/** OMP agent/task id allocated by core. */
	taskId: string;
	/** Opaque remote model selector, when one was requested. */
	model?: string;
	/** Runtime profile name from `task.runtimes`. */
	profileId: string;
	/** Agent definition name (diagnostics only). */
	agentName: string;
	/** Effective workspace directory (already isolation-adjusted by core). */
	cwd: string;
	/** Runtime-specific profile options (validated by `validateProfile`). */
	profile: unknown;
	/** Root of the task tree this spawn belongs to. */
	rootTaskId?: string;
	/** Task ids from root to the parent, for the agent gateway's cycle guard. */
	ancestry?: string[];
	/** 0 for a directly spawned agent. */
	depth?: number;
}

/** Revival context (optional core capability). */
export interface TaskRuntimeReviveContext {
	signal?: AbortSignal;
}

/** Registered task runtime (mirror of the documented core interface). */
export interface TaskRuntime {
	id: string;
	label: string;
	capabilities: TaskRuntimeCapabilities;
	validateProfile?(profile: unknown): void;
	preflight?(request: TaskRuntimePreflightRequest): void | Promise<void>;
	spawn(request: TaskRuntimeSpawnRequest): Promise<TaskRuntimeHandle>;
	revive?(binding: PersistedRuntimeBinding, ctx: TaskRuntimeReviveContext): Promise<TaskRuntimeHandle>;
	dispose?(): Promise<void>;
}

/**
 * The subset of `ExtensionAPI` this extension needs. Core's `ExtensionAPI` gains
 * `registerTaskRuntime`; older cores fail loudly instead of silently doing nothing.
 */
export interface OmpExtensionApi {
	registerTaskRuntime?(runtime: TaskRuntime): void;
	unregisterTaskRuntime?(id: string): void;
}

/** Exact requirement recorded in README and thrown at load time. */
export const CORE_API_REQUIREMENT =
	"OMP core with extension API `pi.registerTaskRuntime(runtime)` (feat/external-task-runtime; not present in 18.12.5)";

/** Fail loudly when loaded into a core that predates the external-runtime seam. */
export function assertCoreTaskRuntimeApi(pi: OmpExtensionApi): asserts pi is Required<OmpExtensionApi> {
	if (typeof pi.registerTaskRuntime !== "function") {
		throw new Error(
			`omp-acp-task-runtime cannot load: ${CORE_API_REQUIREMENT}. ` +
				"Upgrade OMP to a build that exposes pi.registerTaskRuntime, or remove this extension.",
		);
	}
}

/** Names core may pass that would violate the thin contract. */
const FORBIDDEN_INJECTION_KEYS = [
	"systemPrompt",
	"promptPreamble",
	"contextFiles",
	"skills",
	"rules",
	"history",
	"messages",
	"tools",
	"mcpServers",
	"outputSchema",
	"planReference",
] as const;

/**
 * Structural thinness guard. Core must never pass OMP prompt/tool/history payloads to a
 * `promptOwnership: "remote"` runtime; if a future core version does, fail loudly instead
 * of forwarding them to the remote agent.
 */
export function assertNoThinPlaneInjection(request: TaskRuntimeSpawnRequest): void {
	const raw = request as unknown as Record<string, unknown>;
	for (const key of FORBIDDEN_INJECTION_KEYS) {
		const value = raw[key];
		if (value === undefined || value === null) continue;
		if (Array.isArray(value) && value.length === 0) continue;
		if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) continue;
		throw new Error(
			`omp-acp-task-runtime refuses ${key}: thin ACP runtimes own their prompt/tools/history ` +
				"and only accept the task prompt plus the agent-control gateway.",
		);
	}
}
