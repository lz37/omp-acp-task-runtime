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

	it("fails loudly on a core without registerTaskRuntime", () => {
		expect(() => extension({} as never)).toThrow(/registerTaskRuntime/);
	});
});
