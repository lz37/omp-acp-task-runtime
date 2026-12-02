import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { RpcConnection } from "../src/acp/transport.ts";
import type { TaskRuntimeAgentControl, TaskRuntimeAgentWaitRequest } from "../src/core.ts";
import { startAgentControlBridge, type AgentControlBridge } from "../src/gateway/bridge.ts";
import { asRecord } from "../src/guards.ts";
import { BUN, fakeControl, GATEWAY_PATH } from "./helpers.ts";

interface GatewayProcess {
	readonly rpc: RpcConnection;
}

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

interface ToolNameSet {
	list: string;
	task: string;
	send: string;
	wait: string;
	cancel: string;
	status: string;
}

function names(prefix = "t_"): ToolNameSet {
	return {
		list: `${prefix}list`,
		task: `${prefix}task`,
		send: `${prefix}send`,
		wait: `${prefix}wait`,
		cancel: `${prefix}cancel`,
		status: `${prefix}status`,
	};
}

async function startBridge(control: TaskRuntimeAgentControl): Promise<AgentControlBridge> {
	const bridge = await startAgentControlBridge(control);
	cleanup.push(() => bridge.close());
	return bridge;
}

function spawnGateway(env: Record<string, string>): GatewayProcess {
	const child = spawn(BUN, [GATEWAY_PATH], {
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...process.env, ...env },
	});
	if (!child.stdin || !child.stdout) throw new Error("gateway did not expose piped stdio");
	const rpc = new RpcConnection(child.stdout, child.stdin);
	cleanup.push(async () => {
		child.kill("SIGTERM");
		rpc.close(new Error("test teardown"));
	});
	return { rpc };
}

async function initialize(rpc: RpcConnection): Promise<void> {
	await rpc.request("initialize", {
		protocolVersion: "2025-06-18",
		capabilities: {},
		clientInfo: { name: "gateway-test", version: "1.0.0" },
	});
	await rpc.notify("notifications/initialized", {});
}

function toolNamesFrom(value: unknown): string[] {
	const record = asRecord(value);
	const tools = Array.isArray(record?.tools) ? record.tools : [];
	return tools
		.map(tool => asRecord(tool)?.name)
		.filter((name): name is string => typeof name === "string")
		.sort();
}

function callText(value: unknown): { text: string; isError: boolean } {
	const record = asRecord(value);
	const content = Array.isArray(record?.content) ? record.content : [];
	const first = asRecord(content[0]);
	return {
		text: typeof first?.text === "string" ? first.text : "",
		isError: record?.isError === true,
	};
}

function gatewayEnv(
	bridge: { readonly url: string; readonly token: string },
	overrides: Record<string, string> = {},
): Record<string, string> {
	return {
		OMP_AGENT_GATEWAY_URL: bridge.url,
		OMP_AGENT_GATEWAY_TOKEN: bridge.token,
		OMP_AGENT_GATEWAY_SERVER_NAME: "test-gateway",
		...overrides,
	};
}

describe("agent-control MCP gateway", () => {
	it("exposes exactly the granted semantic operations and no OMP coding tools", async () => {
		const control: TaskRuntimeAgentControl = fakeControl();
		const bridge = await startBridge(control);
		const expected = names();
		const gateway = spawnGateway(
			gatewayEnv(bridge, { OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(expected) }),
		);
		await initialize(gateway.rpc);

		const listed = toolNamesFrom(await gateway.rpc.request("tools/list", {}));
		expect(listed).toEqual(Object.values(expected).sort());
		for (const forbidden of ["read", "write", "edit", "bash", "grep", "glob", "apply_patch"]) {
			expect(listed).not.toContain(forbidden);
		}

		const listResult = await gateway.rpc.request("tools/call", {
			name: expected.list,
			arguments: {},
		});
		const listText = callText(listResult);
		expect(listText.isError).toBe(false);
		expect(listText.text).toContain("Root");
		expect(listText.text).toContain("Remote");

		const taskResult = await gateway.rpc.request("tools/call", {
			name: expected.task,
			arguments: { agent: "worker", task: "do work" },
		});
		expect(callText(taskResult).text).toContain("spawned");

		const cycleResult = await gateway.rpc.request("tools/call", {
			name: expected.task,
			arguments: { agent: "cycle", task: "loop" },
		});
		const cycleText = callText(cycleResult);
		expect(cycleText.isError).toBe(true);
		expect(cycleText.text).toMatch(/cycle rejected/);

		const depthResult = await gateway.rpc.request("tools/call", {
			name: expected.task,
			arguments: { agent: "deep", task: "deep" },
		});
		expect(callText(depthResult).text).toMatch(/depth limit/);

		const statusResult = await gateway.rpc.request("tools/call", {
			name: expected.status,
			arguments: { agentId: "Remote" },
		});
		expect(callText(statusResult).text).toContain("idle");

		const cancelResult = await gateway.rpc.request("tools/call", {
			name: expected.cancel,
			arguments: { agentId: "Child" },
		});
		expect(callText(cancelResult).text).toContain("cancelled");

		const waitResult = await gateway.rpc.request("tools/call", {
			name: expected.wait,
			arguments: {},
		});
		expect(callText(waitResult).text).toContain("timedOut");

		const sendResult = await gateway.rpc.request("tools/call", {
			name: expected.send,
			arguments: { agentId: "Remote", message: "hello" },
		});
		expect(callText(sendResult).text).toContain("injected");
	});

	it("forwards optional send mode and cancel reason, rejecting an invalid mode", async () => {
		const sends: unknown[] = [];
		const cancels: unknown[] = [];
		const control = fakeControl({
			onSend: request => {
				sends.push(request);
			},
			onCancel: request => {
				cancels.push(request);
			},
		});
		const bridge = await startBridge(control);
		const expected = names();
		const gateway = spawnGateway(
			gatewayEnv(bridge, { OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(expected) }),
		);
		await initialize(gateway.rpc);

		const listed = asRecord(await gateway.rpc.request("tools/list", {}));
		const tools = (Array.isArray(listed?.tools) ? listed.tools : []).map(tool => asRecord(tool));
		const propertiesOf = (name: string) => {
			const schema = asRecord(tools.find(tool => tool?.name === name)?.inputSchema);
			return asRecord(schema?.properties);
		};
		expect(Object.keys(propertiesOf(expected.send) ?? {}).sort()).toEqual(["agentId", "message", "mode"]);
		expect(Object.keys(propertiesOf(expected.cancel) ?? {}).sort()).toEqual(["agentId", "reason"]);

		const sendResult = await gateway.rpc.request("tools/call", {
			name: expected.send,
			arguments: { agentId: "Remote", message: "hello", mode: "steer" },
		});
		expect(callText(sendResult).text).toContain("injected");

		const cancelResult = await gateway.rpc.request("tools/call", {
			name: expected.cancel,
			arguments: { agentId: "Child", reason: "diagnostic reason" },
		});
		expect(callText(cancelResult).text).toContain("cancelled");

		expect(sends).toEqual([{ agentId: "Remote", message: "hello", mode: "steer" }]);
		expect(cancels).toEqual([{ agentId: "Child", reason: "diagnostic reason" }]);

		const invalid = await gateway.rpc.request("tools/call", {
			name: expected.send,
			arguments: { agentId: "Remote", message: "hello", mode: "bogus" },
		});
		const invalidText = callText(invalid);
		expect(invalidText.isError).toBe(true);
		expect(invalidText.text).toMatch(/mode must be/);
		expect(sends).toHaveLength(1);
	});

	it("waits only on the caller's mailbox and never forwards a wait agent id", async () => {
		const waits: TaskRuntimeAgentWaitRequest[] = [];
		const control = fakeControl({
			onWait: request => {
				waits.push(request);
			},
		});
		const bridge = await startBridge(control);
		const expected = names();
		const gateway = spawnGateway(
			gatewayEnv(bridge, { OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(expected) }),
		);
		await initialize(gateway.rpc);

		const listed = asRecord(await gateway.rpc.request("tools/list", {}));
		const tools = Array.isArray(listed?.tools) ? listed.tools : [];
		const waitTool = tools.map(tool => asRecord(tool)).find(tool => tool?.name === expected.wait);
		const schema = asRecord(waitTool?.inputSchema);
		const properties = asRecord(schema?.properties);
		expect(Object.keys(properties ?? {}).sort()).toEqual(["from", "timeoutMs"]);

		const result = await gateway.rpc.request("tools/call", {
			name: expected.wait,
			arguments: { agentId: "Sibling", from: "Main", timeoutMs: 5 },
		});
		expect(callText(result).text).toContain("timedOut");
		expect(waits).toEqual([{ from: "Main", timeoutMs: 5 }]);
	});

	it("does not widen a restricted grant", async () => {
		const bridge = await startBridge(fakeControl({ operations: ["list", "send"] }));
		const expected = names();
		const gateway = spawnGateway(
			gatewayEnv(bridge, { OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(expected) }),
		);
		await initialize(gateway.rpc);

		const listed = toolNamesFrom(await gateway.rpc.request("tools/list", {}));
		expect(listed).toEqual([expected.list, expected.send].sort());
		const deniedTask = await gateway.rpc.request("tools/call", {
			name: expected.task,
			arguments: { agent: "worker", task: "x" },
		});
		const deniedText = callText(deniedTask);
		expect(deniedText.isError).toBe(true);
		expect(deniedText.text).toMatch(/not granted/);

		const sendResult = await gateway.rpc.request("tools/call", {
			name: expected.send,
			arguments: { agentId: "outside", message: "hi" },
		});
		const sendText = callText(sendResult);
		expect(sendText.isError).toBe(true);
		expect(sendText.text).toMatch(/outside/);
	});

	it("supports a configurable prefix and arbitrary tool names", async () => {
		const bridge = await startBridge(fakeControl());
		const gateway = spawnGateway(gatewayEnv(bridge, { OMP_AGENT_GATEWAY_TOOL_PREFIX: "zzz_" }));
		await initialize(gateway.rpc);
		const listed = toolNamesFrom(await gateway.rpc.request("tools/list", {}));
		expect(listed).toEqual(["zzz_cancel", "zzz_list", "zzz_send", "zzz_status", "zzz_task", "zzz_wait"]);

		const custom = {
			list: "inspect_agents",
			task: "spawn_agent",
			send: "message_agent",
			wait: "await_message",
			cancel: "kill_agent",
			status: "agent_state",
		};
		const bridge2 = await startBridge(fakeControl());
		const gateway2 = spawnGateway(
			gatewayEnv(bridge2, { OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(custom) }),
		);
		await initialize(gateway2.rpc);
		expect(toolNamesFrom(await gateway2.rpc.request("tools/list", {}))).toEqual(
			Object.values(custom).sort(),
		);
	});

	it("fails closed when the core host bridge is unavailable", async () => {
		const gateway = spawnGateway({
			OMP_AGENT_GATEWAY_URL: "",
			OMP_AGENT_GATEWAY_TOKEN: "",
			OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(names()),
		});
		await initialize(gateway.rpc);
		expect(toolNamesFrom(await gateway.rpc.request("tools/list", {}))).toEqual([]);
		const result = await gateway.rpc.request("tools/call", {
			name: "t_list",
			arguments: {},
		});
		const text = callText(result);
		expect(text.isError).toBe(true);
		expect(text.text).toMatch(/unavailable/i);
	});

	it("fails closed on an invalid bridge token", async () => {
		const bridge = await startBridge(fakeControl());
		const gateway = spawnGateway(
			gatewayEnv(bridge, {
				OMP_AGENT_GATEWAY_TOKEN: "wrong-token",
				OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(names()),
			}),
		);
		await initialize(gateway.rpc);
		expect(toolNamesFrom(await gateway.rpc.request("tools/list", {}))).toEqual([]);
		const result = await gateway.rpc.request("tools/call", { name: "t_list", arguments: {} });
		expect(callText(result).isError).toBe(true);
	});

	it("rejects malformed tool arguments without reaching core", async () => {
		const calls: string[] = [];
		const control = fakeControl({
			onTask: request => {
				calls.push(request.agent);
			},
		});
		const bridge = await startBridge(control);
		const expected = names();
		const gateway = spawnGateway(
			gatewayEnv(bridge, { OMP_AGENT_GATEWAY_TOOL_NAMES: JSON.stringify(expected) }),
		);
		await initialize(gateway.rpc);
		const result = await gateway.rpc.request("tools/call", {
			name: expected.task,
			arguments: { agent: "", task: "" },
		});
		expect(callText(result).isError).toBe(true);
		expect(calls).toEqual([]);
	});
});
