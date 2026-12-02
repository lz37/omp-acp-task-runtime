import { describe, expect, it } from "bun:test";
import type { TaskRuntime } from "../src/core.ts";
import extension from "../src/index.ts";
import { ACP_TASK_RUNTIME_CAPABILITIES } from "../src/runtime.ts";

describe("extension registration", () => {
	it("registers the acp external runtime with thin capabilities", () => {
		let registered: TaskRuntime | undefined;
		extension({
			registerTaskRuntime: runtime => {
				registered = runtime;
			},
		});
		expect(registered?.id).toBe("acp");
		expect(registered?.kind).toBe("external");
		expect(registered?.capabilities).toEqual(ACP_TASK_RUNTIME_CAPABILITIES);
		expect(registered?.capabilities.promptOwnership).toBe("remote");
		expect(registered?.capabilities.modelSelection).toBe("runtime-selector");
		expect(registered?.capabilities.nativeRevival).toBe(false);
		expect(registered?.capabilities.focusableSession).toBe(false);
	});

	it("registers per session without a process-global singleton or load-time unregister", () => {
		const first: TaskRuntime[] = [];
		const second: TaskRuntime[] = [];
		const unregistered: string[] = [];
		const api = (sink: TaskRuntime[]) => ({
			registerTaskRuntime: (runtime: TaskRuntime) => {
				sink.push(runtime);
			},
			unregisterTaskRuntime: (id: string) => {
				unregistered.push(id);
			},
		});

		extension(api(first));
		extension(api(second));

		expect(first).toHaveLength(1);
		expect(second).toHaveLength(1);
		expect(first[0]?.id).toBe("acp");
		expect(second[0]?.id).toBe("acp");
		// Each session gets its own runtime instance; no module-global registry.
		expect(first[0]).not.toBe(second[0]);
		// Load only registers. Core rebuilds the selectable set on suspension or
		// unload and disposes session-owned runtimes at teardown.
		expect(unregistered).toEqual([]);
	});

	it("fails loudly on a core without registerTaskRuntime", () => {
		expect(() => extension({} as never)).toThrow(/registerTaskRuntime/);
	});
});
