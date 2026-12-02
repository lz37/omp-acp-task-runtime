import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RpcConnection } from "../src/acp/transport.ts";
import type { TaskRuntimeEvent, TaskRuntimeHandle } from "../src/core.ts";
import { asRecord } from "../src/guards.ts";
import { ACP_TASK_RUNTIME_CAPABILITIES } from "../src/runtime.ts";
import {
	acpProfileOptions,
	fakeControl,
	GATEWAY_PATH,
	makeTempDir,
	paramsOf,
	PEER_PATH,
	readRecords,
	requests,
	responsesFor,
	resultOf,
	spawnTestHandle,
	waitFor,
} from "./helpers.ts";

const cleanup: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
	for (const task of cleanup.splice(0).reverse()) {
		try {
			await task();
		} catch {
			// Best-effort teardown.
		}
	}
});

function testDir(): string {
	const dir = makeTempDir();
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function recordPath(dir: string): string {
	return join(dir, "record.jsonl");
}

function envMap(server: Record<string, unknown>): Record<string, string> {
	const env = Array.isArray(server.env) ? server.env : [];
	const result: Record<string, string> = {};
	for (const entry of env) {
		const pair = asRecord(entry);
		if (pair && typeof pair.name === "string" && typeof pair.value === "string") result[pair.name] = pair.value;
	}
	return result;
}

function statusEdges(events: readonly TaskRuntimeEvent[]): string[] {
	return events
		.filter((event): event is Extract<TaskRuntimeEvent, { type: "status" }> => event.type === "status")
		.map(event => event.status);
}

describe("thin ACP runtime", () => {
	it("registers a thin external runtime with honest capabilities", () => {
		expect(ACP_TASK_RUNTIME_CAPABILITIES).toMatchObject({
			promptOwnership: "remote",
			modelSelection: "runtime-selector",
			structuredOutput: "none",
			nativeRevival: false,
			focusableSession: false,
			speculativeLaunch: false,
			resume: "none",
		});
	});

	it("sends exact initialize/session-new/model/prompt wire and no OMP prompt or tools", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record),
			runtimeModel: "gemini-3-flash",
			prompt: "Do the thing.",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const result = await spawned.handle.runTurn({
			prompt: "Do the thing.",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		expect(result.outcome).toBe("completed");
		expect(result.output).toBe("Hello from fake ACP.");
		expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 5, costUsd: 0.02 });

		const records = readRecords(record);
		const initialize = requests(records, "initialize");
		expect(initialize).toHaveLength(1);
		expect(paramsOf(initialize[0]!)).toEqual({
			protocolVersion: 1,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
			clientInfo: { name: "oh-my-pi", version: "0.1.0" },
		});

		const newSession = requests(records, "session/new");
		expect(newSession).toHaveLength(1);
		const sessionParams = paramsOf(newSession[0]!);
		expect(Object.keys(sessionParams).sort()).toEqual(["cwd", "mcpServers"]);
		expect(sessionParams.cwd).toBe(dir);
		const servers = sessionParams.mcpServers as Array<Record<string, unknown>>;
		expect(servers).toHaveLength(1);
		expect(servers[0]).toMatchObject({
			type: "stdio",
			name: "omp-agent-control",
			command: process.execPath,
			args: [GATEWAY_PATH],
		});
		const gatewayEnv = envMap(servers[0]!);
		expect(gatewayEnv.OMP_AGENT_GATEWAY_URL).toMatch(/^127\.0\.0\.1:\d+$/);
		expect(gatewayEnv.OMP_AGENT_GATEWAY_TOKEN).toMatch(/^[A-Za-z0-9_-]{32}$/);
		expect(gatewayEnv.OMP_AGENT_GATEWAY_SERVER_NAME).toBe("omp-agent-control");
		expect(JSON.parse(gatewayEnv.OMP_AGENT_GATEWAY_TOOL_NAMES ?? "{}")).toEqual({
			list: "omp_agent_list",
			task: "omp_agent_task",
			send: "omp_agent_send",
			wait: "omp_agent_wait",
			cancel: "omp_agent_cancel",
			status: "omp_agent_status",
		});

		const model = requests(records, "session/set_config_option");
		expect(model).toHaveLength(1);
		expect(paramsOf(model[0]!)).toMatchObject({ configId: "model", value: "gemini-3-flash" });

		const prompts = requests(records, "session/prompt");
		expect(prompts).toHaveLength(1);
		expect(paramsOf(prompts[0]!)).toEqual({
			sessionId: "fake-session-1",
			prompt: [{ type: "text", text: "Do the thing." }],
		});
		const promptJson = JSON.stringify(paramsOf(prompts[0]!).prompt);
		for (const forbidden of ["AGENTS.md", "systemPrompt", "yield", "skills", "contextFiles"]) {
			expect(promptJson).not.toContain(forbidden);
		}

		expect(spawned.events.some(event => event.type === "model" && event.display === "gemini-3-flash")).toBe(true);
		expect(spawned.handle.getResolvedModel?.()).toEqual({
			display: "gemini-3-flash",
			identity: "acp:agy/gemini-3-flash",
		});
		expect(spawned.events.filter(event => event.type === "text").map(event => event.text).join("")).toBe(
			"Hello from fake ACP.",
		);
		expect(spawned.events.some(event => event.type === "tool_start" && event.title === "read")).toBe(true);
		expect(spawned.events.some(event => event.type === "tool_end" && event.status === "completed")).toBe(true);
		expect(spawned.events.some(event => event.type === "stage")).toBe(true);
	});

	it("fails loudly when the peer exposes no model selector", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		await expect(
			spawnTestHandle({
				cwd: dir,
				profileOptions: acpProfileOptions(record, { FAKE_ACP_NO_MODEL_OPTION: "1" }),
				runtimeModel: "gemini-3-pro",
			}),
		).rejects.toThrow(/no model selector/);
		expect(requests(readRecords(record), "session/prompt")).toHaveLength(0);
	});

	it("fails loudly on an unsupported remote model and never prompts", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		await expect(
			spawnTestHandle({
				cwd: dir,
				profileOptions: acpProfileOptions(record),
				runtimeModel: "nope",
			}),
		).rejects.toThrow(/not supported.*gemini-3-pro/s);
		const records = readRecords(record);
		expect(requests(records, "session/new")).toHaveLength(1);
		expect(requests(records, "session/prompt")).toHaveLength(0);
	});

	it("rejects legacy model selection before any empty or ambiguous ack can be trusted", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		// A peer can answer `session/set_model` with `{}` while staying on its
		// default; v1 refuses the path outright, so no ack is ever trusted and no
		// prompt can run on an unconfirmed model.
		await expect(
			spawnTestHandle({
				cwd: dir,
				profileOptions: acpProfileOptions(
					record,
					{ FAKE_ACP_NO_MODEL_OPTION: "1" },
					{ legacySetModel: true },
				),
				runtimeModel: "gemini-3-flash",
			}),
		).rejects.toThrow(/legacySetModel is disabled in v1/);

		const records = readRecords(record);
		expect(requests(records, "session/new")).toHaveLength(0);
		expect(requests(records, "session/set_model")).toHaveLength(0);
		expect(requests(records, "session/prompt")).toHaveLength(0);
	});

	it("refuses to prompt when set_config_option does not confirm the selected model", async () => {
		for (const [mode, expected] of [
			["omit", /did not confirm/],
			["mismatch", /reported .*gemini-3-pro/],
		] as const) {
			const dir = testDir();
			const record = recordPath(dir);
			await expect(
				spawnTestHandle({
					cwd: dir,
					profileOptions: acpProfileOptions(record, { FAKE_ACP_SET_CONFIG_MODE: mode }),
					runtimeModel: "gemini-3-flash",
				}),
			).rejects.toThrow(expected);
			const records = readRecords(record);
			expect(requests(records, "session/set_config_option")).toHaveLength(1);
			expect(requests(records, "session/prompt")).toHaveLength(0);
		}
	});

	it("refuses a decoy model option that reports the requested value under another id", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		await expect(
			spawnTestHandle({
				cwd: dir,
				profileOptions: acpProfileOptions(record, { FAKE_ACP_SET_CONFIG_MODE: "decoy" }),
				runtimeModel: "gemini-3-flash",
			}),
		).rejects.toThrow(/did not confirm/);

		const records = readRecords(record);
		const setConfig = requests(records, "session/set_config_option");
		expect(setConfig).toHaveLength(1);
		// Premise: another model-category option reports the requested value,
		// but the exact option id sent above is absent.
		const reply = responsesFor(records, setConfig[0]!.message.id).map(resultOf)[0];
		const options = Array.isArray(reply?.configOptions) ? reply.configOptions : [];
		expect(options).toHaveLength(1);
		expect(asRecord(options[0])).toMatchObject({
			id: "model-alt",
			category: "model",
			currentValue: "gemini-3-flash",
		});
		expect(requests(records, "session/prompt")).toHaveLength(0);
	});

	it("reports config_option_update progress only for the selected model option id", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record, {
				FAKE_ACP_DECOY_MODEL_OPTION: "1",
				FAKE_ACP_CONFIG_UPDATE: "sequence",
			}),
			runtimeModel: "gemini-3-flash",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const result = await spawned.handle.runTurn({
			prompt: "Report progress",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		expect(result.outcome).toBe("completed");

		const models = spawned.events
			.filter((event): event is Extract<TaskRuntimeEvent, { type: "model" }> => event.type === "model")
			.map(event => event.display);
		// Initial selection, then only the real option's update: the decoy update
		// before and after it must never be reported as the resolved model.
		expect(models).toEqual(["gemini-3-flash", "gemini-3-live"]);
		expect(spawned.handle.getResolvedModel?.()).toEqual({
			display: "gemini-3-live",
			identity: "acp:agy/gemini-3-live",
		});
	});

	it("publishes each successful follow-up answer to the agent artifact", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			artifactsDir: dir,
			profileOptions: acpProfileOptions(record, { FAKE_ACP_FOLLOWUP_TEXT: "Second answer." }),
			runtimeModel: "gemini-3-flash",
		});
		cleanup.push(() => spawned.runtime.dispose?.());
		const artifact = join(dir, "Remote.md");
		writeFileSync(artifact, "Hello from fake ACP.");

		const first = await spawned.handle.runTurn({
			prompt: "Initial task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		expect(first.output).toBe("Hello from fake ACP.");

		const deliver = spawned.handle.deliverMessage;
		if (!deliver) throw new Error("deliverMessage is not implemented");
		const delivery = await deliver.call(spawned.handle, { from: "Main", body: "Follow-up body" }, "followUp");
		expect(delivery.outcome).toBe("injected");

		await waitFor(
			() => readFileSync(artifact, "utf8") === "Second answer.",
			5_000,
			"follow-up artifact",
		);
		expect(readFileSync(artifact, "utf8")).toBe("Second answer.");
	});

	it("serializes two queued follow-ups until each prior artifact publishes", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const artifact = join(dir, "Remote.md");
		writeFileSync(artifact, "Initial answer.");
		const spawned = await spawnTestHandle({
			cwd: dir,
			artifactsDir: dir,
			profileOptions: acpProfileOptions(record, {
				FAKE_ACP_PROMPT_TEXTS: "Initial answer.,First follow-up.,Second follow-up.",
				FAKE_ACP_ARTIFACT_PATH: artifact,
				FAKE_ACP_DELAY_MS: "200",
			}),
			runtimeModel: "gemini-3-flash",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const turn = spawned.handle.runTurn({
			prompt: "Initial task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		await waitFor(() => requests(readRecords(record), "session/prompt").length === 1, 5_000, "initial prompt");
		const deliver = spawned.handle.deliverMessage;
		if (!deliver) throw new Error("deliverMessage is not implemented");
		const firstDelivery = await deliver.call(spawned.handle, { from: "Main", body: "First follow-up" }, "followUp");
		const secondDelivery = await deliver.call(
			spawned.handle,
			{ from: "Main", body: "Second follow-up" },
			"followUp",
		);
		expect(firstDelivery.outcome).toBe("queued");
		expect(secondDelivery.outcome).toBe("queued");

		const first = await turn;
		expect(first.output).toBe("Initial answer.");

		await waitFor(
			() => readFileSync(artifact, "utf8") === "Second follow-up.",
			5_000,
			"serialized follow-up artifact",
		);
		expect(readFileSync(artifact, "utf8")).toBe("Second follow-up.");
		expect(requests(readRecords(record), "session/prompt")).toHaveLength(3);
	});

	it("cancels cooperatively with exactly one terminal response", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record, { FAKE_ACP_DELAY_MS: "5000" }),
			runtimeModel: "gemini-3-pro",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const turn = spawned.handle.runTurn({
			prompt: "Long task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		await waitFor(() => requests(readRecords(record), "session/prompt").length === 1, 5_000, "prompt");
		spawned.controller.abort("user cancel");
		const result = await turn;
		expect(result.outcome).toBe("cancelled");

		const records = readRecords(record);
		expect(requests(records, "session/cancel").length).toBeGreaterThanOrEqual(1);
		const promptRequest = requests(records, "session/prompt")[0]!;
		const terminal = responsesFor(records, promptRequest.message.id).filter(entry => {
			const resultBody = resultOf(entry);
			return typeof resultBody.stopReason === "string";
		});
		expect(terminal).toHaveLength(1);
		expect(resultOf(terminal[0]!).stopReason).toBe("cancelled");
		expect(requests(records, "session/prompt")).toHaveLength(1);
	});

	it("escalates an unresponsive cancel without replaying the prompt", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(
				record,
				{ FAKE_ACP_MODE: "hang", FAKE_ACP_IGNORE_CANCEL: "1" },
				{ cancelGraceMs: 200, killGraceMs: 500 },
			),
			runtimeModel: "gemini-3-pro",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const turn = spawned.handle.runTurn({
			prompt: "Hanging task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		await waitFor(() => requests(readRecords(record), "session/prompt").length === 1, 5_000, "prompt");
		spawned.controller.abort("cancel hanging peer");
		const result = await turn;
		expect(result.outcome).toBe("cancelled");

		const records = readRecords(record);
		expect(requests(records, "session/prompt")).toHaveLength(1);
		expect(requests(records, "initialize")).toHaveLength(1);
		expect(requests(records, "session/new")).toHaveLength(1);
	});

	it("reports a peer crash as failure and never restarts or replays", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record, { FAKE_ACP_MODE: "crash" }),
			runtimeModel: "gemini-3-pro",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const result = await spawned.handle.runTurn({
			prompt: "Crash task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		expect(result.outcome).toBe("failed");
		expect(result.error).toMatch(/crash|closed|exit/i);
		const records = readRecords(record);
		expect(requests(records, "initialize")).toHaveLength(1);
		expect(requests(records, "session/new")).toHaveLength(1);
		expect(requests(records, "session/prompt")).toHaveLength(1);
	});

	it("delivers an idle follow-up as the exact next prompt", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record),
			runtimeModel: "gemini-3-pro",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const first = await spawned.handle.runTurn({
			prompt: "Initial task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		expect(first.outcome).toBe("completed");
		const deliver = spawned.handle.deliverMessage;
		if (!deliver) throw new Error("deliverMessage is not implemented");
		const delivery = await deliver.call(spawned.handle, { from: "Main", body: "Follow-up body" }, "followUp");
		expect(delivery.outcome).toBe("injected");
		// The accepted delivery starts the follow-up synchronously: its running
		// edge is newer than the receipt core is about to process.
		expect(spawned.handle.status).toBe("running");
		expect(statusEdges(spawned.events).at(-1)).toBe("running");
		await waitFor(() => requests(readRecords(record), "session/prompt").length === 2, 5_000, "follow-up prompt");
		const prompts = requests(readRecords(record), "session/prompt");
		expect(paramsOf(prompts[1]!).prompt).toEqual([{ type: "text", text: "Follow-up body" }]);
	});

	it("suspends the idle reaper during a follow-up and re-arms it only on idle", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		let handle: TaskRuntimeHandle | undefined;
		let turnSettled = false;
		// Mirrors core's scheduleIdleTtl/markBusy decision without a wall clock:
		// an idle edge on a genuinely idle handle arms the reaper; a running
		// edge clears it. The reaper can only fire while `armed` is true.
		let armed = false;
		const armIfIdle = (): void => {
			armed = turnSettled && handle?.status === "idle";
		};
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record, { FAKE_ACP_DELAY_MS: "400" }),
			runtimeModel: "gemini-3-pro",
			onEvent: event => {
				if (event.type !== "status") return;
				if (event.status === "idle") armIfIdle();
				else armed = false;
			},
		});
		cleanup.push(() => spawned.runtime.dispose?.());
		handle = spawned.handle;

		const first = await spawned.handle.runTurn({
			prompt: "Initial task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		expect(first.outcome).toBe("completed");
		turnSettled = true;
		armIfIdle(); // core schedules the TTL itself after a completed initial turn
		expect(armed).toBe(true);

		const deliver = spawned.handle.deliverMessage;
		if (!deliver) throw new Error("deliverMessage is not implemented");
		const delivery = await deliver.call(spawned.handle, { from: "Main", body: "Follow-up body" }, "followUp");
		expect(delivery.outcome).toBe("injected");
		const edgesAtDelivery = statusEdges(spawned.events).length;
		// The running edge emitted by the accepted delivery cleared the reaper;
		// no receipt-driven markBusy is needed (core bumps statusVersion first).
		expect(armed).toBe(false);
		await waitFor(() => requests(readRecords(record), "session/prompt").length === 2, 5_000, "follow-up prompt");

		// While the follow-up is busy there is no idle edge to re-arm the TTL.
		expect(spawned.handle.status).toBe("running");
		expect(statusEdges(spawned.events).slice(edgesAtDelivery)).toEqual([]);
		expect(armed).toBe(false);

		await waitFor(() => spawned.handle.status === "idle", 5_000, "follow-up idle");
		expect(armed).toBe(true);
		expect(statusEdges(spawned.events)).toEqual(["running", "idle", "running", "idle"]);
	});

	it("publishes a terminal edge so core retires a failed follow-up handle", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const retired = Promise.withResolvers<void>();
		let handle: TaskRuntimeHandle | undefined;
		let turnSettled = false;
		let retiring = false;
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record, { FAKE_ACP_CRASH_PROMPT: "2" }),
			runtimeModel: "gemini-3-pro",
			onEvent: () => {
				// Mirrors core's retireIfTerminal: after the initial turn settled,
				// every event re-reads handle.status and retires a terminal handle.
				if (!turnSettled || retiring) return;
				const status = handle?.status;
				if (status !== "failed" && status !== "cancelled" && status !== "disposed") return;
				retiring = true;
				void handle?.dispose().then(() => retired.resolve());
			},
		});
		cleanup.push(() => spawned.runtime.dispose?.());
		handle = spawned.handle;

		const first = await spawned.handle.runTurn({
			prompt: "Initial task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		expect(first.outcome).toBe("completed");
		turnSettled = true;

		const deliver = spawned.handle.deliverMessage;
		if (!deliver) throw new Error("deliverMessage is not implemented");
		const delivery = await deliver.call(spawned.handle, { from: "Main", body: "Crash the peer" }, "followUp");
		expect(delivery.outcome).toBe("injected");
		await retired.promise;
		expect(spawned.handle.status).toBe("disposed");
		expect(statusEdges(spawned.events)).toEqual(["running", "idle", "running"]);
		expect(spawned.events.some(event => event.type === "stage" && event.label === "runtime failed")).toBe(true);
		expect(requests(readRecords(record), "session/prompt")).toHaveLength(2);
	});

	it("queues an aside while running, preserves the initial result, then runs it", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record, { FAKE_ACP_DELAY_MS: "300" }),
			runtimeModel: "gemini-3-pro",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const turn = spawned.handle.runTurn({
			prompt: "Initial task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		await waitFor(() => requests(readRecords(record), "session/prompt").length === 1, 5_000, "initial prompt");
		const deliver = spawned.handle.deliverMessage;
		if (!deliver) throw new Error("deliverMessage is not implemented");
		const delivery = await deliver.call(spawned.handle, { from: "Main", body: "Aside body" }, "aside");
		expect(delivery.outcome).toBe("queued");

		const result = await turn;
		expect(result.outcome).toBe("completed");
		expect(result.output).toBe("Hello from fake ACP.");
		expect(result.usage).toMatchObject({ outputTokens: 5 });
		// A queued aside keeps the handle busy at initial settlement: core sees
		// `running`, not a genuine idle edge, so it never arms the idle reaper.
		expect(spawned.handle.status).toBe("running");
		expect(statusEdges(spawned.events)).toEqual(["running", "running"]);
		await waitFor(() => requests(readRecords(record), "session/prompt").length === 2, 5_000, "aside prompt");
		const prompts = requests(readRecords(record), "session/prompt");
		expect(paramsOf(prompts[1]!).prompt).toEqual([{ type: "text", text: "Aside body" }]);
	});

	it("steers a running turn with cancel-and-prompt and returns the follow-up result", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record, { FAKE_ACP_DELAY_MS: "400" }),
			runtimeModel: "gemini-3-pro",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const turn = spawned.handle.runTurn({
			prompt: "Initial task",
			turn: "initial",
			signal: spawned.controller.signal,
		});
		await waitFor(() => requests(readRecords(record), "session/prompt").length === 1, 5_000, "initial prompt");
		const deliver = spawned.handle.deliverMessage;
		if (!deliver) throw new Error("deliverMessage is not implemented");
		const delivery = await deliver.call(spawned.handle, { from: "Main", body: "Steer body" }, "steer");
		expect(delivery.outcome).toBe("queued");
		const result = await turn;
		expect(result.outcome).toBe("completed");
		expect(result.output).toBe("Hello from fake ACP.");

		const records = readRecords(record);
		const prompts = requests(records, "session/prompt");
		expect(prompts).toHaveLength(2);
		expect(paramsOf(prompts[1]!).prompt).toEqual([{ type: "text", text: "Steer body" }]);
		expect(requests(records, "session/cancel").length).toBeGreaterThanOrEqual(1);
		const firstResult = responsesFor(records, prompts[0]!.message.id).map(resultOf);
		expect(firstResult.some(body => body.stopReason === "cancelled")).toBe(true);
	});

	it("disposes the runtime and its live handle idempotently", async () => {
		const dir = testDir();
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(join(dir, "unused.jsonl")),
			runtimeModel: "gemini-3-pro",
		});
		expect(spawned.handle.status).toBe("idle");

		await spawned.runtime.dispose?.();
		await spawned.runtime.dispose?.();

		expect(spawned.handle.status).toBe("disposed");
	});

	it("preflights profile, command, plan mode, and isolation fail-closed", async () => {
		const dir = testDir();
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(join(dir, "unused.jsonl")),
			runtimeModel: "gemini-3-pro",
		});
		cleanup.push(() => spawned.runtime.dispose?.());

		const profile = {
			id: "agy",
			runtimeId: "acp",
			options: acpProfileOptions(join(dir, "unused.jsonl")),
		};
		expect(() => spawned.runtime.validateProfile?.(profile)).not.toThrow();
		expect(() =>
			spawned.runtime.validateProfile?.({
				id: "bad",
				runtimeId: "acp",
				options: { ...acpProfileOptions(join(dir, "unused.jsonl")), bogus: true },
			}),
		).toThrow(/bogus/);
		expect(() =>
			spawned.runtime.preflight?.({
				agentName: "remote",
				cwd: dir,
				profile,
				planMode: true,
				isolated: false,
				maxRuntimeMs: 0,
			}),
		).toThrow(/plan mode/);
	});

	it("passes an empty mcpServers list when the gateway is explicitly disabled", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record, {}, { agentControl: { enabled: false } }),
			runtimeModel: "gemini-3-pro",
		});
		cleanup.push(() => spawned.runtime.dispose?.());
		await waitFor(() => requests(readRecords(record), "session/new").length === 1, 5_000, "session/new");
		const sessionParams = paramsOf(requests(readRecords(record), "session/new")[0]!);
		expect(sessionParams.mcpServers).toEqual([]);
	});

	it("wires the advertised gateway to the live scoped host control plane", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const control = fakeControl();
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record),
			runtimeModel: "gemini-3-pro",
			control,
		});
		cleanup.push(() => spawned.runtime.dispose?.());
		await waitFor(() => requests(readRecords(record), "session/new").length === 1, 5_000, "session/new");
		const sessionParams = paramsOf(requests(readRecords(record), "session/new")[0]!);
		const servers = sessionParams.mcpServers as Array<Record<string, unknown>>;
		const server = servers[0]!;
		const gatewayEnv = envMap(server);
		const command = server.command;
		const args = server.args;
		if (typeof command !== "string" || !Array.isArray(args)) throw new Error("gateway descriptor is malformed");
		const child = spawn(command, args.filter((arg): arg is string => typeof arg === "string"), {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, ...gatewayEnv },
		});
		if (!child.stdin || !child.stdout) throw new Error("gateway stdio missing");
		const rpc = new RpcConnection(child.stdout, child.stdin);
		cleanup.push(() => {
			child.kill("SIGTERM");
			rpc.close(new Error("gateway test done"));
		});
		await rpc.request("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "runtime-gateway-test", version: "1.0.0" },
		});
		const listed = asRecord(await rpc.request("tools/list", {}));
		const tools = Array.isArray(listed?.tools) ? listed.tools : [];
		expect(tools.map(tool => asRecord(tool)?.name).sort()).toEqual([
			"omp_agent_cancel",
			"omp_agent_list",
			"omp_agent_send",
			"omp_agent_status",
			"omp_agent_task",
			"omp_agent_wait",
		]);
		const listResult = asRecord(
			await rpc.request("tools/call", { name: "omp_agent_list", arguments: {} }),
		);
		const content = Array.isArray(listResult?.content) ? listResult.content : [];
		const text = asRecord(content[0])?.text;
		expect(typeof text).toBe("string");
		expect(String(text)).toContain("Root");
		expect(String(text)).toContain("Remote");
	});

	it("exposes only the six semantic operations to the remote peer", async () => {
		const dir = testDir();
		const record = recordPath(dir);
		const control = fakeControl({ operations: ["list", "send"] });
		const spawned = await spawnTestHandle({
			cwd: dir,
			profileOptions: acpProfileOptions(record),
			runtimeModel: "gemini-3-pro",
			control,
		});
		cleanup.push(() => spawned.runtime.dispose?.());
		expect(control.grant().operations).toEqual(["list", "send"]);
		// The gateway descriptor is the only MCP entry, and it never carries OMP tools.
		const servers = paramsOf(requests(readRecords(record), "session/new")[0]!).mcpServers as Array<
			Record<string, unknown>
		>;
		expect(servers).toHaveLength(1);
		expect(servers[0]!.name).toBe("omp-agent-control");
		expect(servers[0]!.type).toBe("stdio");
		expect(PEER_PATH.endsWith("fake-acp-peer.ts")).toBe(true);
	});
});
