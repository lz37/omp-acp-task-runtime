/**
 * Thin ACP task runtime registered through `pi.registerTaskRuntime`.
 *
 * Core owns selection, preflight, lifecycle, artifacts, and agent-control
 * authorization. This runtime owns the ACP process/session, the exact task
 * prompt, remote model selection, progress mapping, cancellation, and the
 * optional agent-control MCP gateway. It never receives or injects OMP prompts,
 * tools, skills, rules, context files, history, or OMP MCP servers.
 */

import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AcpClient, toUsageReport } from "./acp/client.ts";
import type { McpServer, PromptResponse } from "./acp/protocol.ts";
import type {
	TaskRuntime,
	TaskRuntimeAgentDeliveryResult,
	TaskRuntimeCapabilities,
	TaskRuntimeHandle,
	TaskRuntimeHandleStatus,
	TaskRuntimeHost,
	TaskRuntimePreflightRequest,
	TaskRuntimeProfile,
	TaskRuntimeResolvedModel,
	TaskRuntimeSpawnRequest,
	TaskRuntimeTurnInput,
	TaskRuntimeTurnResult,
	TaskRuntimeUsageReport,
} from "./core.ts";
import { AcpRuntimeError } from "./errors.ts";
import { startAgentControlBridge, type AgentControlBridge } from "./gateway/bridge.ts";
import { asRecord } from "./guards.ts";
import { isCommandAvailable, parseAcpProfile, type AcpProfile } from "./profile.ts";

const DEFAULT_RUNTIME_ID = "acp";
const DEFAULT_CLIENT_VERSION = "0.1.0";
const MAX_TEXT_BUFFER_BYTES = 2 * 1024 * 1024;
/** Bound on waiting for core's one-time initial artifact before a follow-up replaces it. */
const INITIAL_ARTIFACT_WAIT_MS = 2_000;
const ARTIFACT_POLL_MS = 25;

/** Capabilities of the thin ACP runtime. Every external flag is explicit. */
export const ACP_TASK_RUNTIME_CAPABILITIES: TaskRuntimeCapabilities = Object.freeze({
	promptOwnership: "remote",
	modelSelection: "runtime-selector",
	streamingProgress: true,
	toolActivity: true,
	cancellation: true,
	steering: "cancel-and-prompt",
	usageReporting: "partial",
	structuredOutput: "none",
	workspaceIsolation: "cooperative-cwd",
	readOnlyEnforcement: "none",
	nativeRevival: false,
	focusableSession: false,
	speculativeLaunch: false,
	resume: "none",
});

export interface AcpTaskRuntimeOptions {
	readonly id?: string;
	readonly label?: string;
	readonly clientVersion?: string;
}

function summarize(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	try {
		const text = typeof value === "string" ? value : JSON.stringify(value);
		return text.length > 200 ? `${text.slice(0, 200)}…` : text;
	} catch {
		return undefined;
	}
}

function contentText(content: unknown): string | undefined {
	const block = asRecord(content);
	if (!block) return undefined;
	if (block.type === "text" && typeof block.text === "string") return block.text;
	const resource = asRecord(block.resource);
	if (block.type === "resource" && resource && typeof resource.text === "string") return resource.text;
	return undefined;
}

function buildGatewayServer(profile: AcpProfile, bridge: AgentControlBridge): McpServer {
	const control = profile.options.agentControl;
	const env: Record<string, string> = {
		...control.env,
		OMP_AGENT_GATEWAY_URL: bridge.url,
		OMP_AGENT_GATEWAY_TOKEN: bridge.token,
		OMP_AGENT_GATEWAY_SERVER_NAME: control.serverName,
		OMP_AGENT_GATEWAY_TOOL_PREFIX: control.toolPrefix,
		OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(control.toolNames),
	};
	return {
		type: "stdio",
		name: control.serverName,
		command: control.command,
		args: control.args,
		env: Object.entries(env).map(([name, value]) => ({ name, value })),
	};
}

interface HandleOptions {
	readonly runtimeId: string;
	readonly profileId?: string;
	readonly client: AcpClient;
	readonly profile: AcpProfile;
	readonly host: TaskRuntimeHost;
	readonly bridge?: AgentControlBridge;
	onDispose(handle: AcpTaskHandle): void;
}

/** Live handle for one ACP session. */
class AcpTaskHandle implements TaskRuntimeHandle {
	readonly runtimeId: string;
	readonly profileId?: string;
	readonly capabilities = ACP_TASK_RUNTIME_CAPABILITIES;
	readonly #client: AcpClient;
	readonly #profile: AcpProfile;
	readonly #host: TaskRuntimeHost;
	readonly #bridge?: AgentControlBridge;
	readonly #onDispose: (handle: AcpTaskHandle) => void;

	#status: TaskRuntimeHandleStatus = "idle";
	#running = false;
	#disposed = false;
	#cancelRequested = false;
	#cancelSent = false;
	#cancelReason: string | undefined;
	#steerRequested = false;
	#promptDone = true;
	#promptGate: Promise<void> = Promise.resolve();
	#queue: Array<{ body: string }> = [];
	#steerQueue: string[] = [];
	#textBuffer = "";
	#textBytes = 0;
	#toolTitles = new Map<string, string>();
	#usage: TaskRuntimeUsageReport | undefined;
	#resolvedModel: TaskRuntimeResolvedModel | undefined;
	#initialOutput: string | undefined;
	#initialArtifactSettled = false;
	#contextTokens: number | undefined;
	#contextWindow: number | undefined;
	#costUsd: number | undefined;

	constructor(options: HandleOptions) {
		this.runtimeId = options.runtimeId;
		this.profileId = options.profileId;
		this.#client = options.client;
		this.#profile = options.profile;
		this.#host = options.host;
		this.#bridge = options.bridge;
		this.#onDispose = options.onDispose;
		const model = this.#client.resolvedModel;
		if (model) this.#resolvedModel = { display: model.display, identity: model.identity };
	}

	get status(): TaskRuntimeHandleStatus {
		return this.#status;
	}

	get isRunning(): boolean {
		return this.#running;
	}

	async runTurn(input: TaskRuntimeTurnInput): Promise<TaskRuntimeTurnResult> {
		if (this.#disposed) return { outcome: "failed", output: "", error: "ACP runtime is disposed." };
		if (this.#running) throw new AcpRuntimeError("turn_in_progress", "An ACP turn is already running.");
		// Core persists the initial turn result itself; only adaptor-owned
		// follow-up turns publish their terminal answer.
		return await this.#execute(input.prompt, input.signal, false);
	}

	/** Starts or queues an OMP `write agent://<id>` message; core maps modes. */
	async deliverMessage(
		message: { readonly from: string; readonly body: string; readonly replyTo?: string; readonly progress?: boolean },
		mode: "steer" | "aside" | "followUp",
	): Promise<TaskRuntimeAgentDeliveryResult> {
		if (this.#disposed) return { outcome: "rejected", error: "ACP runtime is disposed." };
		const body = message.body;
		if (body.trim().length === 0) return { outcome: "rejected", error: "Message body is empty." };
		if (mode === "steer") {
			this.#steerQueue.push(body);
			if (this.#running) {
				void this.#requestSteer();
				return { outcome: "queued" };
			}
			this.#scheduleDrain();
			return { outcome: "injected" };
		}
		if (this.#running) {
			this.#queue.push({ body });
			return { outcome: "queued" };
		}
		this.#queue.push({ body });
		this.#scheduleDrain();
		return { outcome: "injected" };
	}

	/** Cooperative cancel first, then process-group termination. Idempotent. */
	async cancel(reason?: string): Promise<void> {
		if (this.#disposed) return;
		this.#cancelRequested = true;
		if (reason !== undefined) this.#cancelReason = reason;
		if (!this.#running) return;
		if (!this.#cancelSent) {
			this.#cancelSent = true;
			await this.#client.cancel();
		}
		await this.#awaitPromptSettled(this.#profile.options.cancelGraceMs);
		if (this.#running && !this.#promptDone && !this.#disposed) {
			// The peer ignored session/cancel; terminate the process group. The
			// pending prompt rejects and the turn settles as cancelled.
			const termination = await this.#client.terminate();
			if (termination === "signalled") {
				this.#cancelReason = `${this.#cancelReason ?? "Cancelled"}; ACP process group still alive after SIGKILL (termination unconfirmed)`;
			}
		}
	}

	getResolvedModel(): TaskRuntimeResolvedModel | undefined {
		return this.#resolvedModel ? { ...this.#resolvedModel } : undefined;
	}

	getUsageSnapshot(): TaskRuntimeUsageReport | undefined {
		return this.#usage ? { ...this.#usage } : undefined;
	}

	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#status = "disposed";
		this.#queue.length = 0;
		this.#steerQueue.length = 0;
		await this.#bridge?.close();
		await this.#client.close();
		this.#onDispose(this);
	}

	async #execute(prompt: string, signal: AbortSignal, publishResult: boolean): Promise<TaskRuntimeTurnResult> {
		const startedAt = Date.now();
		this.#running = true;
		this.#status = "running";
		this.#cancelRequested = false;
		this.#cancelSent = false;
		this.#cancelReason = undefined;
		this.#steerRequested = false;
		this.#resetTurnBuffer();
		this.#usage = undefined;
		this.#costUsd = undefined;
		this.#host.emit({ type: "status", status: "running" });

		const onAbort = () => {
			this.#cancelRequested = true;
			void this.cancel(signal.reason ? String(signal.reason) : "Cancelled");
		};
		if (!signal.aborted) signal.addEventListener("abort", onAbort, { once: true });

		let outcome: TaskRuntimeTurnResult["outcome"] = "failed";
		let error: string | undefined;
		let stopReason: string | undefined;
		let currentPrompt = prompt;

		try {
			while (true) {
				if (this.#cancelRequested) {
					outcome = "cancelled";
					error = this.#cancelReason ?? "Cancelled";
					break;
				}
				let response: PromptResponse | undefined;
				let promptError: unknown;
				const gate = Promise.withResolvers<void>();
				this.#promptGate = gate.promise;
				this.#promptDone = false;
				try {
					if (signal.aborted) throw new AcpRuntimeError("cancelled", "Cancelled before the turn started");
					response = await this.#client.prompt(currentPrompt, update => this.#onUpdate(update));
				} catch (failure) {
					promptError = failure;
				} finally {
					this.#promptDone = true;
					gate.resolve();
				}

				if (!response) {
					const steer = this.#takeSteer(signal.aborted);
					if (steer !== undefined) {
						currentPrompt = steer;
						continue;
					}
					if (this.#cancelRequested || signal.aborted) {
						outcome = "cancelled";
						error =
							this.#cancelReason ??
							(promptError instanceof Error
								? promptError.message
								: signal.reason ? String(signal.reason) : "Cancelled");
					} else {
						outcome = "failed";
						error = this.#failureMessage(promptError);
					}
					break;
				}

				stopReason = response.stopReason;
				if (response.stopReason === "cancelled") {
					const steer = this.#takeSteer(signal.aborted);
					if (steer !== undefined) {
						currentPrompt = steer;
						continue;
					}
				}

				const usage = toUsageReport(response.usage);
				if (usage) {
					const report: TaskRuntimeUsageReport = { ...usage };
					if (this.#costUsd !== undefined) report.costUsd = this.#costUsd;
					this.#usage = report;
					this.#host.emit({ type: "usage", usage: report });
				} else if (this.#costUsd !== undefined) {
					this.#usage = { costUsd: this.#costUsd };
				}

				switch (response.stopReason) {
					case "end_turn":
						outcome = "completed";
						break;
					case "cancelled":
						outcome = "cancelled";
						error = this.#cancelRequested
							? (this.#cancelReason ?? "Cancelled")
							: "Remote agent cancelled the turn";
						break;
					default:
						outcome = "failed";
						error = `Remote ACP agent stopped with ${response.stopReason}`;
						break;
				}
				break;
			}
		} catch (failure) {
			if (this.#cancelRequested || signal.aborted) {
				outcome = "cancelled";
				error = failure instanceof Error ? failure.message : String(failure);
			} else {
				outcome = "failed";
				error = this.#failureMessage(failure);
			}
		} finally {
			signal.removeEventListener("abort", onAbort);
			// `#running` stays true through result/artifact publication so a queued
			// turn cannot start until the prior turn fully settles.
			this.#promptDone = true;
			this.#steerRequested = false;
			this.#settleStatus(outcome);
		}

		const result = this.#result(outcome, this.#textBuffer, error, stopReason, startedAt);
		if (!publishResult && outcome === "completed") this.#initialOutput = result.output;
		try {
			if (publishResult && outcome === "completed") await this.#publishFollowUpResult(result.output);
		} finally {
			this.#running = false;
			if (outcome === "completed") this.#scheduleDrain();
		}
		return result;
	}

	/**
	 * Publish the latest completed adaptor-owned follow-up as the agent artifact.
	 * Core writes the initial result once; follow-up turns are adaptor-owned, so
	 * without this the artifact would keep only the first answer. Best-effort:
	 * the turn result is already authoritative.
	 */
	async #publishFollowUpResult(output: string): Promise<void> {
		const artifactsDir = this.#host.artifactsDir;
		if (!artifactsDir || output.trim().length === 0) return;
		const path = join(artifactsDir, `${this.#host.agentId}.md`);
		await this.#awaitInitialArtifact(path);
		const temp = `${path}.tmp-${randomUUID()}`;
		try {
			await writeFile(temp, output, "utf8");
			await rename(temp, path);
		} catch {
			await rm(temp, { force: true }).catch(() => {});
		}
	}

	/**
	 * Core writes the initial turn's artifact once, after settlement; a parked
	 * follow-up can otherwise finish and publish here first, only to be
	 * overwritten by that initial answer. Wait (bounded) for core's one-time file
	 * to land before the first follow-up replacement.
	 */
	async #awaitInitialArtifact(path: string): Promise<void> {
		if (this.#initialArtifactSettled) return;
		const initial = this.#initialOutput;
		if (initial === undefined || initial.trim().length === 0) {
			this.#initialArtifactSettled = true;
			return;
		}
		const deadline = Date.now() + INITIAL_ARTIFACT_WAIT_MS;
		while (Date.now() < deadline) {
			try {
				await stat(path);
				this.#initialArtifactSettled = true;
				return;
			} catch {
				// Core has not published the initial artifact yet.
			}
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, ARTIFACT_POLL_MS);
			await promise;
		}
		this.#initialArtifactSettled = true;
	}

	/**
	 * Publish the status edge core keys off after a turn settles.
	 *
	 * - A queued follow-up keeps the handle visibly busy (`running`) and no
	 *   `idle` edge is emitted, so core never arms its idle TTL between turns.
	 * - A completed, quiescent turn emits `idle`, which lets core re-arm the
	 *   idle TTL for a keep-alive handle.
	 * - A terminal turn emits a final event (core's status event has no
	 *   terminal value) so core re-reads `handle.status` and retires a
	 *   failed/cancelled follow-up instead of leaking it until the idle TTL.
	 */
	#settleStatus(outcome: TaskRuntimeTurnResult["outcome"]): void {
		if (this.#disposed) {
			this.#status = "disposed";
			return;
		}
		if (outcome === "completed") {
			if (this.#queue.length > 0 || this.#steerQueue.length > 0 || this.#steerRequested) {
				this.#status = "running";
			} else {
				this.#status = "idle";
				this.#host.emit({ type: "status", status: "idle" });
			}
			// The next prompt starts from #execute's post-publication tail, never
			// from here: a queued turn must not begin before this turn's result and
			// artifact have settled.
			return;
		}
		const terminal = outcome === "cancelled" ? "cancelled" : "failed";
		this.#status = terminal;
		this.#host.emit({ type: "stage", label: `runtime ${terminal}` });
	}

	#takeSteer(aborted: boolean): string | undefined {
		if (aborted || this.#cancelRequested || !this.#steerRequested || this.#steerQueue.length === 0) {
			return undefined;
		}
		const next = this.#steerQueue.shift();
		if (next === undefined) return undefined;
		this.#steerRequested = false;
		this.#host.emit({ type: "stage", label: "steering" });
		this.#resetTurnBuffer();
		this.#usage = undefined;
		this.#costUsd = undefined;
		return next;
	}

	async #requestSteer(): Promise<void> {
		if (!this.#running || this.#disposed) return;
		this.#steerRequested = true;
		try {
			await this.#client.cancel();
		} catch {
			// Termination below handles an unresponsive peer.
		}
		await this.#awaitPromptSettled(this.#profile.options.cancelGraceMs);
		if (!this.#steerRequested) return;
		if (this.#running && !this.#promptDone && !this.#disposed) {
			const termination = await this.#client.terminate();
			if (termination === "signalled") {
				this.#cancelReason = `${this.#cancelReason ?? "Cancelled"}; ACP process group still alive after SIGKILL (termination unconfirmed)`;
			}
		}
	}

	async #awaitPromptSettled(graceMs: number): Promise<void> {
		if (this.#promptDone) return;
		const gate = Promise.withResolvers<void>();
		const timer = setTimeout(gate.resolve, graceMs);
		await Promise.race([this.#promptGate, gate.promise]);
		clearTimeout(timer);
	}

	#resetTurnBuffer(): void {
		this.#textBuffer = "";
		this.#textBytes = 0;
		this.#toolTitles.clear();
	}

	#result(
		outcome: TaskRuntimeTurnResult["outcome"],
		output: string,
		error: string | undefined,
		stopReason: string | undefined,
		startedAt: number,
	): TaskRuntimeTurnResult {
		const model = this.#resolvedModel;
		return {
			outcome,
			output,
			...(error === undefined ? {} : { error }),
			...(stopReason === undefined ? {} : { stopReason }),
			...(this.#usage === undefined ? {} : { usage: this.#usage }),
			requests: 1,
			...(this.#contextTokens === undefined ? {} : { contextTokens: this.#contextTokens }),
			...(this.#contextWindow === undefined ? {} : { contextWindow: this.#contextWindow }),
			...(model?.display === undefined ? {} : { resolvedModel: model.display }),
			...(model?.identity === undefined ? {} : { resolvedModelIdentity: model.identity }),
			durationMs: Date.now() - startedAt,
		};
	}

	#failureMessage(failure: unknown): string {
		const message = failure instanceof Error ? failure.message : String(failure);
		const stderr = this.#client.process.stderr.text().trim();
		return stderr ? `${message}\n${stderr.slice(-2000)}` : message;
	}

	#scheduleDrain(): void {
		if (this.#disposed || this.#running) return;
		const steer = this.#steerQueue.shift();
		if (steer !== undefined) {
			void this.#execute(steer, this.#host.signal, true).catch(() => {});
			return;
		}
		const next = this.#queue.shift();
		if (!next) return;
		void this.#execute(next.body, this.#host.signal, true).catch(() => {});
	}

	#onUpdate(update: Record<string, unknown>): void {
		const kind = update.sessionUpdate;
		if (typeof kind !== "string") return;
		switch (kind) {
			case "agent_message_chunk": {
				const text = contentText(update.content);
				if (!text) return;
				if (this.#textBytes < MAX_TEXT_BUFFER_BYTES) {
					const remaining = MAX_TEXT_BUFFER_BYTES - this.#textBytes;
					const slice = text.length > remaining ? text.slice(0, remaining) : text;
					this.#textBuffer += slice;
					this.#textBytes += Buffer.byteLength(slice, "utf8");
				}
				this.#host.emit({ type: "text", text });
				return;
			}
			case "agent_thought_chunk": {
				const text = contentText(update.content);
				if (text) this.#host.emit({ type: "thinking", text });
				return;
			}
			case "tool_call": {
				const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
				if (!id) return;
				const title = typeof update.title === "string" ? update.title : undefined;
				const kindName = typeof update.kind === "string" ? update.kind : undefined;
				if (title) this.#toolTitles.set(id, title);
				const input = summarize(update.rawInput);
				this.#host.emit({
					type: "tool_start",
					toolCallId: id,
					...(title === undefined ? {} : { title }),
					...(kindName === undefined ? {} : { kind: kindName }),
					...(input === undefined ? {} : { input }),
				});
				const status = update.status;
				if (status === "completed" || status === "failed") {
					this.#emitToolEnd(id, title, status, summarize(update.rawOutput));
				}
				return;
			}
			case "tool_call_update": {
				const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
				if (!id) return;
				const title = typeof update.title === "string" ? update.title : this.#toolTitles.get(id);
				if (title) this.#toolTitles.set(id, title);
				const status = update.status;
				if (status === "completed" || status === "failed") {
					this.#emitToolEnd(id, title, status, summarize(update.rawOutput));
				} else {
					this.#host.emit({
						type: "tool_update",
						toolCallId: id,
						...(title === undefined ? {} : { title }),
						...(typeof status === "string" ? { status } : {}),
					});
				}
				return;
			}
			case "plan": {
				const entries = update.entries;
				if (!Array.isArray(entries)) return;
				for (const entry of entries) {
					const record = asRecord(entry);
					if (record?.status === "in_progress" && typeof record.content === "string") {
						this.#host.emit({ type: "stage", label: record.content });
						return;
					}
				}
				return;
			}
			case "usage_update": {
				const used = typeof update.used === "number" ? update.used : undefined;
				const size = typeof update.size === "number" ? update.size : undefined;
				if (used !== undefined) this.#contextTokens = used;
				if (size !== undefined) this.#contextWindow = size;
				const cost = asRecord(update.cost);
				if (cost && cost.currency === "USD" && typeof cost.amount === "number") {
					this.#costUsd = cost.amount;
					this.#usage = { ...this.#usage, costUsd: cost.amount };
					this.#host.emit({ type: "usage", usage: { costUsd: cost.amount } });
				}
				return;
			}
			case "config_option_update": {
				const options = update.configOptions;
				if (!Array.isArray(options)) return;
				// Only the exact config option selected for the model may report
				// progress; a same-category decoy must never be mistaken for it.
				const modelConfigId = this.#client.modelConfigId;
				if (modelConfigId === undefined) return;
				for (const candidate of options) {
					const option = asRecord(candidate);
					if (!option || option.id !== modelConfigId) continue;
					if (typeof option.currentValue !== "string") continue;
					const identity = `acp:${this.#profile.profileId}/${option.currentValue}`;
					this.#resolvedModel = { display: option.currentValue, identity };
					this.#host.emit({ type: "model", display: option.currentValue, identity });
					return;
				}
				return;
			}
			case "current_mode_update": {
				if (typeof update.currentModeId === "string") {
					this.#host.emit({ type: "stage", label: `mode: ${update.currentModeId}` });
				}
				return;
			}
			case "session_info_update": {
				if (typeof update.title === "string" && update.title.length > 0) {
					this.#host.emit({ type: "stage", label: update.title });
				}
				return;
			}
			default:
				return;
		}
	}

	#emitToolEnd(id: string, title: string | undefined, status: "completed" | "failed", output: string | undefined): void {
		this.#toolTitles.delete(id);
		this.#host.emit({
			type: "tool_end",
			toolCallId: id,
			...(title === undefined ? {} : { title }),
			status,
			...(output === undefined ? {} : { output }),
			...(status === "failed" ? { isError: true } : {}),
		});
	}
}

/** Creates the thin ACP runtime object registered by the extension factory. */
export function createAcpTaskRuntime(options: AcpTaskRuntimeOptions = {}): TaskRuntime {
	const id = options.id ?? DEFAULT_RUNTIME_ID;
	const label = options.label ?? "ACP (thin external)";
	const clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION;
	const handles = new Set<AcpTaskHandle>();

	const runtime: TaskRuntime = {
		id,
		label,
		kind: "external",
		capabilities: ACP_TASK_RUNTIME_CAPABILITIES,
		validateProfile(profile) {
			parseAcpProfile(profile);
		},
		preflight(request: TaskRuntimePreflightRequest) {
			const profile = parseAcpProfile(request.profile);
			if (!isCommandAvailable(profile.options.command)) {
				throw new AcpRuntimeError(
					"preflight_failed",
					`ACP command ${JSON.stringify(profile.options.command)} is not executable (profile "${profile.profileId}").`,
				);
			}
			if (profile.options.agentControl.enabled && !isCommandAvailable(profile.options.agentControl.command)) {
				throw new AcpRuntimeError(
					"preflight_failed",
					`Agent-control gateway command ${JSON.stringify(profile.options.agentControl.command)} is not executable.`,
				);
			}
			if (request.isolated) {
				throw new AcpRuntimeError(
					"preflight_failed",
					"Thin ACP runtimes do not support isolated worktrees in this version; spawn without isolated: true.",
				);
			}
			if (request.planMode) {
				throw new AcpRuntimeError(
					"preflight_failed",
					'Thin ACP runtimes declare readOnlyEnforcement "none" and cannot run in plan mode.',
				);
			}
		},
		async spawn(request: TaskRuntimeSpawnRequest): Promise<TaskRuntimeHandle> {
			if (request.signal.aborted) {
				throw new AcpRuntimeError("spawn_failed", "Spawn cancelled before start.");
			}
			if (!request.host.agents || typeof request.host.agents.grant !== "function") {
				throw new AcpRuntimeError(
					"gateway_unavailable",
					"Core host agent-control API is unavailable; thin ACP agent-control fails closed.",
				);
			}
			const profileValue: TaskRuntimeProfile = {
				id: request.profileId ?? "inline",
				runtimeId: id,
				options: request.options,
			};
			const profile = parseAcpProfile(profileValue);
			let bridge: AgentControlBridge | undefined;
			if (profile.options.agentControl.enabled) {
				bridge = await startAgentControlBridge(request.host.agents, { signal: request.signal });
			}
			const mcpServers: McpServer[] = bridge ? [buildGatewayServer(profile, bridge)] : [];
			let client: AcpClient;
			try {
				client = await AcpClient.connect({
					profile,
					cwd: request.cwd,
					mcpServers,
					...(request.runtimeModel === undefined ? {} : { runtimeModel: request.runtimeModel }),
					signal: request.signal,
					clientVersion,
				});
			} catch (error) {
				await bridge?.close();
				throw error;
			}
			let handle: AcpTaskHandle;
			handle = new AcpTaskHandle({
				runtimeId: id,
				...(request.profileId === undefined ? {} : { profileId: request.profileId }),
				client,
				profile,
				host: request.host,
				...(bridge === undefined ? {} : { bridge }),
				onDispose: disposed => {
					handles.delete(disposed);
				},
			});
			handles.add(handle);
			const model = handle.getResolvedModel();
			if (model?.display) {
				request.host.emit({
					type: "model",
					display: model.display,
					...(model.identity === undefined ? {} : { identity: model.identity }),
				});
			}
			return handle;
		},
		async dispose() {
			await Promise.allSettled([...handles].map(handle => handle.dispose()));
			handles.clear();
		},
	};
	return runtime;
}
