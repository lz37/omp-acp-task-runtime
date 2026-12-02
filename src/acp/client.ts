/**
 * Thin ACP v1 client: process lifecycle, initialize, session/new, config-option
 * model selection, exact prompt forwarding, permissions, and cancellation.
 *
 * It never receives or sends OMP system prompts, tools, skills, rules, context
 * files, history, or OMP MCP servers. The only MCP server ever advertised is the
 * adaptor's agent-control gateway.
 */

import { AcpModelSelectionError, AcpRuntimeError, type AdvertisedModel } from "../errors.ts";
import { expectArray, expectObject, expectString, optionalStringField } from "../guards.ts";
import type { AcpProfile } from "../profile.ts";
import type {
	AuthMethod,
	InitializeResponse,
	McpServer,
	NewSessionRequest,
	NewSessionResponse,
	PermissionOption,
	PromptResponse,
	RequestPermissionResponse,
	SessionConfigOption,
	SessionModeState,
	SetSessionConfigOptionResponse,
	Usage,
} from "./protocol.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";
import { AcpProcess } from "./process.ts";
import { buildChildEnv } from "./process.ts";
import { RpcConnection, RpcError } from "./transport.ts";

/** Connection inputs supplied by the runtime. */
export interface AcpConnectOptions {
	readonly profile: AcpProfile;
	readonly cwd: string;
	readonly mcpServers: readonly McpServer[];
	readonly runtimeModel?: string;
	readonly signal: AbortSignal;
	readonly clientVersion: string;
}

/** Session facts cached after `session/new`. */
export interface AcpSessionState {
	readonly sessionId: string;
	readonly modes?: SessionModeState | null;
	readonly configOptions: SessionConfigOption[];
	readonly agentCapabilities: Readonly<Record<string, unknown>>;
	readonly authMethods: readonly AuthMethod[];
}

interface ActivePrompt {
	readonly sessionId: string;
	onUpdate(update: Record<string, unknown>): void;
}

/** Rejects a startup step after `ms`, calling `onTimeout` first to release the peer. */
async function withStartupTimeout<T>(
	promise: Promise<T>,
	ms: number,
	label: string,
	onTimeout: () => void,
): Promise<T> {
	const gate = Promise.withResolvers<{ timeout: true }>();
	const timer = setTimeout(() => gate.resolve({ timeout: true }), ms);
	try {
		const winner = await Promise.race([promise, gate.promise]);
		if (winner && typeof winner === "object" && "timeout" in winner) {
			onTimeout();
			throw new AcpRuntimeError("initialize_failed", `ACP startup timed out during ${label} (${ms}ms)`);
		}
		return winner as T;
	} finally {
		clearTimeout(timer);
	}
}

function sleep(ms: number): Promise<void> {
	const gate = Promise.withResolvers<void>();
	setTimeout(gate.resolve, ms);
	return gate.promise;
}

/** Resolved model details after config-option selection. */
export interface ResolvedRemoteModel {
	readonly display?: string;
	readonly identity?: string;
}

/** A live ACP client bound to one remote session. */
export class AcpClient {
	readonly #process: AcpProcess;
	readonly #rpc: RpcConnection;
	readonly #profile: AcpProfile;
	readonly #clientVersion: string;
	#initializeResponse: InitializeResponse | undefined;
	#session: AcpSessionState | undefined;
	#active: ActivePrompt | undefined;
	#closed = false;
	#resolvedModel: ResolvedRemoteModel | undefined;
	/** Exact config option id selected for the model, reused for later progress updates. */
	#modelConfigId: string | undefined;

	private constructor(process: AcpProcess, profile: AcpProfile, clientVersion: string) {
		this.#process = process;
		this.#rpc = process.rpc;
		this.#profile = profile;
		this.#clientVersion = clientVersion;
		this.#installHandlers();
	}

	/** Spawns the peer, initializes it, opens a session, and applies mode/model. */
	static async connect(options: AcpConnectOptions): Promise<AcpClient> {
		const { profile, cwd, signal } = options;
		if (signal.aborted) {
			throw new AcpRuntimeError("spawn_failed", "Spawn cancelled before the ACP process started.");
		}
		const env = buildChildEnv(profile.options.inheritEnv, profile.options.env);
		const processHandle = AcpProcess.spawn({
			command: profile.options.command,
			args: profile.options.args,
			cwd,
			env,
			stderrLimitBytes: profile.options.stderrLimitBytes,
		});
		const client = new AcpClient(processHandle, profile, options.clientVersion);
		const onAbort = () => {
			void processHandle.terminate(0, 200);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await withStartupTimeout(
				client.#initialize(),
				profile.startupTimeoutMs,
				"initialize",
				() => void processHandle.terminate(0, 200),
			);
			await withStartupTimeout(
				client.#newSession(cwd, options.mcpServers),
				profile.startupTimeoutMs,
				"session/new",
				() => void processHandle.terminate(0, 200),
			);
			if (profile.options.mode) {
				await withStartupTimeout(
					client.#applyMode(profile.options.mode),
					profile.startupTimeoutMs,
					"session/set_mode",
					() => void processHandle.terminate(0, 200),
				);
			}
			await withStartupTimeout(
				client.#applyModel(options.runtimeModel),
				profile.startupTimeoutMs,
				"model selection",
				() => void processHandle.terminate(0, 200),
			);
			return client;
		} catch (error) {
			await client.close();
			if (error instanceof AcpRuntimeError) throw error;
			const detail = processHandle.stderr.text().trim();
			throw new AcpRuntimeError(
				"spawn_failed",
				`ACP startup failed: ${error instanceof Error ? error.message : String(error)}` +
					(detail ? `\n${detail.slice(-2000)}` : ""),
				{ cause: error },
			);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	get sessionId(): string {
		return this.#requireSession().sessionId;
	}

	get session(): AcpSessionState {
		return this.#requireSession();
	}

	get profileId(): string {
		return this.#profile.profileId;
	}

	get resolvedModel(): ResolvedRemoteModel | undefined {
		return this.#resolvedModel;
	}

	/** Exact config option id used for model selection (`undefined` when none was selected). */
	get modelConfigId(): string | undefined {
		return this.#modelConfigId;
	}

	get process(): AcpProcess {
		return this.#process;
	}

	get closed(): Promise<undefined> {
		return this.#rpc.closed;
	}

	/** Sends exactly one text block as the prompt and streams updates to `onUpdate`. */
	async prompt(text: string, onUpdate: (update: Record<string, unknown>) => void): Promise<PromptResponse> {
		if (this.#closed) throw new AcpRuntimeError("disposed", "ACP client is closed.");
		if (this.#active) throw new AcpRuntimeError("turn_in_progress", "An ACP turn is already running.");
		const session = this.#requireSession();
		this.#active = { sessionId: session.sessionId, onUpdate };
		try {
			return await this.#rpc.request<PromptResponse>("session/prompt", {
				sessionId: session.sessionId,
				prompt: [{ type: "text", text }],
			});
		} finally {
			this.#active = undefined;
		}
	}

	/** Cooperative `session/cancel` notification. */
	async cancel(): Promise<void> {
		const session = this.#session;
		if (!session || this.#closed) return;
		try {
			await this.#rpc.notify("session/cancel", { sessionId: session.sessionId });
		} catch {
			// The peer may already be gone; termination handles the rest.
		}
	}

	/** Best-effort `session/close`, then terminate the process group. Idempotent. */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		const session = this.#session;
		if (session) {
			try {
				await Promise.race([
					this.#rpc.request("session/close", { sessionId: session.sessionId }),
					sleep(250).then(() => undefined),
				]);
			} catch {
				// Optional method; ignore.
			}
		}
		this.#rpc.close(new AcpRuntimeError("disposed", "ACP client closed."));
		await this.#process.terminate(this.#profile.options.cancelGraceMs, this.#profile.options.killGraceMs);
	}

	/** Terminates the process group immediately (cancellation escalation). */
	async terminate(): Promise<void> {
		await this.#process.terminate(this.#profile.options.cancelGraceMs, this.#profile.options.killGraceMs);
	}

	#requireSession(): AcpSessionState {
		if (!this.#session) throw new AcpRuntimeError("session_failed", "ACP session has not been created.");
		return this.#session;
	}

	#installHandlers(): void {
		this.#rpc.onNotification("session/update", params => {
			if (!this.#active) return;
			let notification: Record<string, unknown>;
			try {
				notification = expectObject(params, "session/update");
				expectString(notification.sessionId, "session/update.sessionId");
				const update = expectObject(notification.update, "session/update.update");
				if (notification.sessionId !== this.#active.sessionId) return;
				this.#active.onUpdate(update);
			} catch {
				// Malformed notifications are ignored; the turn settles on the response/close.
			}
		});

		this.#rpc.handleRequest("session/request_permission", params => this.#answerPermission(params));
		this.#rpc.handleRequest("elicitation/create", () => ({ action: "cancel" }));

		const failClosed = (method: string) => () => {
			throw RpcError.methodNotFound(method);
		};
		this.#rpc.handleRequest("fs/read_text_file", failClosed("fs/read_text_file"));
		this.#rpc.handleRequest("fs/write_text_file", failClosed("fs/write_text_file"));
		this.#rpc.handleRequest("terminal/create", failClosed("terminal/create"));
		this.#rpc.handleRequest("terminal/output", failClosed("terminal/output"));
		this.#rpc.handleRequest("terminal/wait_for_exit", failClosed("terminal/wait_for_exit"));
		this.#rpc.handleRequest("terminal/kill", failClosed("terminal/kill"));
		this.#rpc.handleRequest("terminal/release", failClosed("terminal/release"));
	}

	async #initialize(): Promise<void> {
		const response = await this.#rpc.request<InitializeResponse>("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
			clientInfo: { name: "oh-my-pi", version: this.#clientVersion },
		});
		if (typeof response?.protocolVersion !== "number" || response.protocolVersion < PROTOCOL_VERSION) {
			throw new AcpRuntimeError(
				"initialize_failed",
				`ACP peer negotiated unsupported protocol version ${String(response?.protocolVersion)}`,
			);
		}
		this.#initializeResponse = response;
	}

	async #newSession(cwd: string, mcpServers: readonly McpServer[]): Promise<void> {
		const request: NewSessionRequest = {
			cwd,
			mcpServers: [...mcpServers],
			...(this.#profile.options.additionalDirectories.length > 0
				? { additionalDirectories: this.#profile.options.additionalDirectories }
				: {}),
		};
		let response: NewSessionResponse;
		try {
			response = await this.#rpc.request<NewSessionResponse>("session/new", request);
		} catch (error) {
			const retried = await this.#retryAfterAuth(error, request);
			if (!retried) throw this.#sessionError(error);
			response = retried;
		}
		if (typeof response?.sessionId !== "string" || response.sessionId.length === 0) {
			throw new AcpRuntimeError("session_failed", "ACP session/new returned no sessionId.");
		}
		this.#session = {
			sessionId: response.sessionId,
			modes: response.modes,
			configOptions: response.configOptions ?? [],
			agentCapabilities: this.#initializeResponse?.agentCapabilities ?? {},
			authMethods: this.#initializeResponse?.authMethods ?? [],
		};
	}

	#sessionError(error: unknown): AcpRuntimeError {
		const message = error instanceof Error ? error.message : String(error);
		const stderr = this.#process.stderr.text().trim();
		return new AcpRuntimeError(
			"session_failed",
			`ACP session/new failed: ${message}` + (stderr ? `\n${stderr.slice(-2000)}` : ""),
			{ cause: error },
		);
	}

	/** Handles auth-required failures once when the profile names an auth method. */
	async #retryAfterAuth(error: unknown, request: NewSessionRequest): Promise<NewSessionResponse | undefined> {
		const methodId = this.#profile.options.authMethod;
		if (!methodId) return undefined;
		const authLike =
			(error instanceof RpcError && error.code === -32000) ||
			/auth(entication)?[ _-]?required|not authenticated|unauthori[sz]ed/i.test(
				error instanceof Error ? error.message : String(error),
			);
		if (!authLike) return undefined;
		const methods = this.#initializeResponse?.authMethods ?? [];
		const method = methods.find(candidate => candidate.id === methodId);
		if (!method) {
			throw new AcpRuntimeError(
				"auth_required",
				`ACP peer requires authentication; profile requested "${methodId}" but advertised: ${
					methods.map(candidate => candidate.id).join(", ") || "none"
				}.`,
				{ cause: error },
			);
		}
		if (method.type === "env_var") {
			throw new AcpRuntimeError(
				"auth_required",
				`ACP peer requires environment variable ${method.variable} before session/new (auth method "${method.id}").`,
				{ cause: error },
			);
		}
		if (method.type === "terminal") {
			const command = [method.command, ...(method.args ?? [])].filter(Boolean).join(" ");
			throw new AcpRuntimeError(
				"auth_required",
				`ACP peer requires interactive terminal login (auth method "${method.id}"): ${command || "run the agent's login command"}.`,
				{ cause: error },
			);
		}
		await this.#rpc.request("authenticate", { methodId: method.id });
		return await this.#rpc.request<NewSessionResponse>("session/new", request);
	}

	async #applyMode(mode: string): Promise<void> {
		const session = this.#requireSession();
		const available = session.modes?.availableModes ?? [];
		const match = available.find(candidate => candidate.id === mode);
		if (!match) {
			throw new AcpRuntimeError(
				"mode_unsupported",
				`ACP mode ${JSON.stringify(mode)} is not available; advertised: ${
					available.map(candidate => `${candidate.id} (${candidate.name})`).join(", ") || "none"
				}.`,
			);
		}
		await this.#rpc.request("session/set_mode", { sessionId: session.sessionId, modeId: match.id });
	}

	#modelOption(): SessionConfigOption | undefined {
		const options = this.#session?.configOptions ?? [];
		return options.find(option => option.category === "model") ?? options.find(option => option.id === "model");
	}

	#advertisedModels(option: SessionConfigOption | undefined): AdvertisedModel[] {
		if (!option || option.type !== "select") return [];
		return option.options.map(candidate => ({ value: candidate.value, name: candidate.name }));
	}

	async #applyModel(requested: string | undefined): Promise<void> {
		const session = this.#requireSession();
		const option = this.#modelOption();
		if (requested === undefined) {
			if (option?.type === "select") {
				const current = option.currentValue;
				const display = option.options.find(candidate => candidate.value === current)?.name ?? current;
				this.#modelConfigId = option.id;
				this.#resolvedModel = { display, identity: `acp:${this.#profile.profileId}/${current}` };
			}
			return;
		}

		if (!option) {
			if (this.#profile.options.legacySetModel) {
				try {
					await this.#rpc.request("session/set_model", { sessionId: session.sessionId, modelId: requested });
					this.#resolvedModel = {
						display: requested,
						identity: `acp:${this.#profile.profileId}/${requested}`,
					};
					return;
				} catch (error) {
					throw new AcpModelSelectionError(
						requested,
						[],
						`Legacy session/set_model failed: ${error instanceof Error ? error.message : String(error)}.`,
					);
				}
			}
			throw new AcpModelSelectionError(
				requested,
				[],
				"The peer exposed no configOptions model selector; set options.legacySetModel for pre-configOptions agents.",
			);
		}

		if (option.type !== "select") {
			throw new AcpModelSelectionError(requested, [], "The model option is not a select option.");
		}
		const advertised = this.#advertisedModels(option);
		const exact = option.options.filter(candidate => candidate.value === requested);
		let matches = exact;
		if (matches.length === 0) {
			const needle = requested.toLowerCase();
			matches = option.options.filter(
				candidate => candidate.value.toLowerCase() === needle || candidate.name.toLowerCase() === needle,
			);
		}
		if (matches.length === 0) throw new AcpModelSelectionError(requested, advertised);
		if (matches.length > 1) {
			throw new AcpModelSelectionError(
				requested,
				advertised,
				"The selector matches multiple advertised models; use the exact value.",
			);
		}
		const selected = matches[0];
		if (!selected) throw new AcpModelSelectionError(requested, advertised);
		let response: SetSessionConfigOptionResponse;
		try {
			response = await this.#rpc.request<SetSessionConfigOptionResponse>("session/set_config_option", {
				sessionId: session.sessionId,
				configId: option.id,
				value: selected.value,
			});
		} catch (error) {
			throw new AcpModelSelectionError(
				requested,
				advertised,
				`The peer rejected config option ${JSON.stringify(selected.value)}: ${
					error instanceof Error ? error.message : String(error)
				}.`,
			);
		}
		// A successful JSON-RPC response is not proof the peer switched models.
		// Require the confirmation to come from the exact config option id that
		// was sent, with exactly the requested value, before any prompt can run
		// on a different model. A same-category option with another id is not
		// evidence that this option changed.
		const configOptions = Array.isArray(response?.configOptions) ? response.configOptions : undefined;
		const confirmed = configOptions?.find(candidate => candidate.id === option.id);
		if (!confirmed) {
			throw new AcpModelSelectionError(
				requested,
				advertised,
				`The peer did not confirm the model selection: session/set_config_option returned no ${JSON.stringify(
					option.id,
				)} config option. Refusing to prompt without confirmation.`,
			);
		}
		if (confirmed.type !== "select") {
			throw new AcpModelSelectionError(
				requested,
				advertised,
				"The peer confirmed the model option as a non-select option; cannot verify the active model.",
			);
		}
		if (confirmed.currentValue !== selected.value) {
			throw new AcpModelSelectionError(
				requested,
				advertised,
				`The peer reported ${JSON.stringify(confirmed.currentValue)} as the current model instead of ${JSON.stringify(
					selected.value,
				)}. Refusing to prompt with a different model.`,
			);
		}
		this.#session = { ...session, configOptions: configOptions ?? [] };
		this.#modelConfigId = option.id;
		this.#resolvedModel = {
			display: selected.name || selected.value,
			identity: `acp:${this.#profile.profileId}/${selected.value}`,
		};
	}

	async #answerPermission(params: unknown): Promise<RequestPermissionResponse> {
		let options: PermissionOption[] = [];
		let kind: string | undefined;
		try {
			const request = expectObject(params, "session/request_permission");
			options = expectArray(request.options, "session/request_permission.options").map(candidate => {
				const option = expectObject(candidate, "permission option");
				return {
					optionId: expectString(option.optionId, "permission option.optionId"),
					name: expectString(option.name, "permission option.name"),
					kind: expectString(option.kind, "permission option.kind") as PermissionOption["kind"],
				};
			});
			const toolCall = expectObject(request.toolCall, "session/request_permission.toolCall");
			kind = optionalStringField(toolCall, "kind", "session/request_permission.toolCall");
		} catch {
			return { outcome: { outcome: "cancelled" } };
		}

		const pick = (wanted: PermissionOption["kind"]): PermissionOption | undefined =>
			options.find(option => option.kind === wanted);
		const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
		const selected = (option: PermissionOption): RequestPermissionResponse => ({
			outcome: { outcome: "selected", optionId: option.optionId },
		});

		switch (this.#profile.permissionPolicy) {
			case "allow-always": {
				const allow = pick("allow_always") ?? pick("allow_once");
				return allow ? selected(allow) : cancelled;
			}
			case "allow-once": {
				const allow = pick("allow_once");
				return allow ? selected(allow) : cancelled;
			}
			case "auto-allow-read": {
				if (kind === "read" || kind === "search" || kind === "think") {
					const allow = pick("allow_once");
					if (allow) return selected(allow);
				}
				const reject = pick("reject_once") ?? pick("reject_always");
				return reject ? selected(reject) : cancelled;
			}
			case "prompt-parent":
			case "reject":
			default: {
				const reject = pick("reject_once") ?? pick("reject_always");
				return reject ? selected(reject) : cancelled;
			}
		}
	}
}

/** Maps ACP usage to the core report shape. */
export function toUsageReport(usage: Usage | null | undefined): {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
} | undefined {
	if (!usage) return undefined;
	return {
		inputTokens: Math.max(0, Math.trunc(usage.inputTokens ?? 0)),
		outputTokens: Math.max(0, Math.trunc(usage.outputTokens ?? 0)),
		totalTokens: Math.max(0, Math.trunc(usage.totalTokens ?? 0)),
		cacheReadTokens: Math.max(0, Math.trunc(usage.cachedReadTokens ?? 0)),
		cacheWriteTokens: Math.max(0, Math.trunc(usage.cachedWriteTokens ?? 0)),
	};
}
