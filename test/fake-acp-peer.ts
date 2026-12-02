#!/usr/bin/env bun
/**
 * Deterministic ACP v1 peer for tests. Records every inbound and outbound
 * JSON-RPC message to FAKE_ACP_RECORD as JSONL ({direction, message, at}).
 *
 * Knobs:
 *   FAKE_ACP_RECORD          required for assertions
 *   FAKE_ACP_MODELS          comma-separated model values
 *   FAKE_ACP_DEFAULT_MODEL   initial currentValue
 *   FAKE_ACP_TEXT            assistant text (default "Hello from fake ACP.")
 *   FAKE_ACP_DELAY_MS        delay before the prompt response
 *   FAKE_ACP_MODE            "normal" | "hang" | "crash"
 *   FAKE_ACP_IGNORE_CANCEL   "1" to ignore session/cancel
 */

import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const recordPath = process.env.FAKE_ACP_RECORD;
const models = (process.env.FAKE_ACP_MODELS ?? "gemini-3-pro,gemini-3-flash")
	.split(",")
	.map(value => value.trim())
	.filter(Boolean);
const defaultModel = process.env.FAKE_ACP_DEFAULT_MODEL ?? models[0] ?? "gemini-3-pro";
const assistantText = process.env.FAKE_ACP_TEXT ?? "Hello from fake ACP.";
const followupText = process.env.FAKE_ACP_FOLLOWUP_TEXT;
// Comma-separated per-prompt answers; overrides TEXT/FOLLOWUP_TEXT when present.
const promptTexts = (process.env.FAKE_ACP_PROMPT_TEXTS ?? "")
	.split(",")
	.map(value => value.trim())
	.filter(Boolean);
// When set, a prompt after the first fails if the artifact does not already
// hold the previous prompt's answer (serialization assertion).
const artifactPath = process.env.FAKE_ACP_ARTIFACT_PATH;
const delayMs = Number.parseInt(process.env.FAKE_ACP_DELAY_MS ?? "0", 10) || 0;
const mode = process.env.FAKE_ACP_MODE ?? "normal";
const ignoreCancel = process.env.FAKE_ACP_IGNORE_CANCEL === "1";
const noModelOption = process.env.FAKE_ACP_NO_MODEL_OPTION === "1";
// "confirm" (default) mirrors the selected value; "omit" drops configOptions;
// "mismatch" echoes the old value on the same option; "decoy" reports the
// requested value on a different option id, leaving the sent id absent.
const setConfigMode = process.env.FAKE_ACP_SET_CONFIG_MODE ?? "confirm";
const crashPrompt = Number.parseInt(process.env.FAKE_ACP_CRASH_PROMPT ?? "0", 10) || 0;
// "1" advertises a second `category: "model"` option with a different id, so
// later updates cannot be matched by category alone.
const decoyModelOption = process.env.FAKE_ACP_DECOY_MODEL_OPTION === "1";
// "sequence" streams decoy -> real -> decoy config_option_update notifications.
const configUpdate = process.env.FAKE_ACP_CONFIG_UPDATE ?? "none";
const sessionId = process.env.FAKE_ACP_SESSION_ID ?? "fake-session-1";

let currentModel = defaultModel;
let promptCount = 0;
let activePrompt: { id: string | number; cancelled: boolean } | undefined;

function record(direction: "in" | "out", message: unknown): void {
	if (!recordPath) return;
	appendFileSync(recordPath, `${JSON.stringify({ direction, message, at: Date.now() })}\n`);
}

function send(message: Record<string, unknown>): void {
	record("out", message);
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id: string | number, result: unknown): void {
	send({ jsonrpc: "2.0", id, result });
}

function sendError(id: string | number | null, code: number, message: string): void {
	send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notifySession(update: Record<string, unknown>): void {
	send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function modelOption(): Record<string, unknown> {
	return {
		type: "select",
		id: "model",
		name: "Model",
		category: "model",
		currentValue: currentModel,
		options: models.map(value => ({ value, name: value })),
	};
}

function decoyOption(): Record<string, unknown> {
	return {
		type: "select",
		id: "model-alt",
		name: "Model (alt)",
		category: "model",
		currentValue: "decoy-model",
		options: models.map(value => ({ value, name: value })),
	};
}

function finishPrompt(): void {
	const prompt = activePrompt;
	if (!prompt) return;
	activePrompt = undefined;
	if (prompt.cancelled) {
		sendResult(prompt.id, { stopReason: "cancelled" });
		return;
	}
	sendResult(prompt.id, {
		stopReason: "end_turn",
		usage: {
			inputTokens: 10,
			outputTokens: 5,
			totalTokens: 15,
			cachedReadTokens: 0,
			cachedWriteTokens: 0,
		},
	});
}

function textForPrompt(count: number): string {
	const exact = promptTexts[count - 1];
	if (exact !== undefined) return exact;
	if (count > 1 && followupText !== undefined) return followupText;
	return assistantText;
}

/** True when the previous prompt's answer is already the published artifact. */
function priorArtifactPublished(): boolean {
	if (!artifactPath || promptCount <= 1) return true;
	const expected = promptTexts[promptCount - 2];
	if (expected === undefined) return true;
	try {
		return readFileSync(artifactPath, "utf8") === expected;
	} catch {
		return false;
	}
}

function streamPromptUpdates(): void {
	notifySession({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Considering the task" } });
	const text = textForPrompt(promptCount);
	const split = Math.ceil(text.length / 2);
	notifySession({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(0, split) } });
	notifySession({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text.slice(split) } });
	notifySession({
		sessionUpdate: "tool_call",
		toolCallId: "tool-1",
		title: "read",
		kind: "read",
		status: "in_progress",
		rawInput: { path: "src/a.ts" },
	});
	notifySession({
		sessionUpdate: "tool_call_update",
		toolCallId: "tool-1",
		status: "completed",
		rawOutput: "ok",
	});
	notifySession({
		sessionUpdate: "plan",
		entries: [{ content: "Inspect the task", status: "in_progress" }],
	});
	notifySession({
		sessionUpdate: "usage_update",
		size: 200000,
		used: 1234,
		cost: { amount: 0.02, currency: "USD" },
	});
	if (configUpdate === "sequence") {
		notifySession({ sessionUpdate: "config_option_update", configOptions: [decoyOption()] });
		currentModel = "gemini-3-live";
		notifySession({ sessionUpdate: "config_option_update", configOptions: [modelOption()] });
		notifySession({ sessionUpdate: "config_option_update", configOptions: [decoyOption()] });
	}
}

async function handlePrompt(id: string | number): Promise<void> {
	promptCount += 1;
	if (mode === "crash" || (crashPrompt > 0 && promptCount === crashPrompt)) {
		process.stderr.write("fake peer crashing\n");
		process.exit(7);
	}
	if (activePrompt) {
		sendError(id, -32001, "session busy");
		return;
	}
	activePrompt = { id, cancelled: false };
	if (!priorArtifactPublished()) {
		activePrompt = undefined;
		sendError(id, -32000, `prompt ${promptCount} started before the prior artifact was published`);
		return;
	}
	if (mode === "hang") return;
	streamPromptUpdates();
	if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
	finishPrompt();
}

function handleCancel(): void {
	if (!activePrompt) return;
	if (ignoreCancel) return;
	activePrompt.cancelled = true;
	finishPrompt();
}

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
lines.on("line", line => {
	const trimmed = line.trim();
	if (trimmed.length === 0) return;
	let message: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
		message = parsed as Record<string, unknown>;
	} catch {
		return;
	}
	record("in", message);
	const method = message.method;
	if (typeof method !== "string") return;
	if (method === "session/cancel" && message.id === undefined) {
		handleCancel();
		return;
	}
	const id = message.id;
	if (typeof id !== "string" && typeof id !== "number") return;
	const params =
		typeof message.params === "object" && message.params !== null && !Array.isArray(message.params)
			? (message.params as Record<string, unknown>)
			: {};

	switch (method) {
		case "initialize":
			sendResult(id, {
				protocolVersion: 1,
				agentCapabilities: { loadSession: false },
				authMethods: [],
				agentInfo: { name: "fake-acp", version: "1.0.0" },
			});
			return;
		case "session/new":
			sendResult(id, {
				sessionId,
				modes: {
					currentModeId: "default",
					availableModes: [
						{ id: "default", name: "Default" },
						{ id: "read-only", name: "Read only" },
					],
				},
				configOptions: noModelOption ? [] : decoyModelOption ? [modelOption(), decoyOption()] : [modelOption()],
			});
			return;
		case "session/set_config_option": {
			const value = params.value;
			if (setConfigMode === "omit") {
				sendResult(id, {});
				return;
			}
			if (setConfigMode === "decoy") {
				if (typeof value === "string") currentModel = value;
				sendResult(id, { configOptions: [{ ...modelOption(), id: "model-alt" }] });
				return;
			}
			if (typeof value === "string" && setConfigMode === "confirm") currentModel = value;
			sendResult(id, {
				configOptions: decoyModelOption ? [modelOption(), decoyOption()] : [modelOption()],
			});
			return;
		}
		case "session/set_mode":
			sendResult(id, {});
			return;
		case "session/close":
			sendResult(id, {});
			return;
		case "authenticate":
			sendResult(id, {});
			return;
		case "session/prompt":
			void handlePrompt(id);
			return;
		default:
			sendError(id, -32601, `method not found: ${method}`);
			return;
	}
});

lines.on("close", () => {
	process.exit(0);
});

process.stdin.on("end", () => {
	process.exit(0);
});
