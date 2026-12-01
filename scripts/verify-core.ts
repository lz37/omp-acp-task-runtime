#!/usr/bin/env bun
/**
 * Verifies the adaptor against the real core task-runtime registry.
 *
 * Requires `OMP_CORE=... bun run link:core` first. Registers the runtime in a
 * fresh registry (core validates id, label, kind, spawn, and thin capabilities)
 * and prints the resulting id list. Does not spawn an ACP process.
 */

import { TaskRuntimeRegistry } from "@oh-my-pi/pi-coding-agent/task/runtime/registry";
import { createAcpTaskRuntime } from "../src/runtime.ts";

const registry = TaskRuntimeRegistry.global();
const runtime = createAcpTaskRuntime();
registry.register(runtime, "omp-acp-task-runtime/verify-core");
const registered = registry.get(runtime.id);
if (!registered) {
	console.error(`Core registry did not retain runtime "${runtime.id}"`);
	process.exit(1);
}
console.log(
	JSON.stringify({
		ids: registry.ids(),
		id: registered.id,
		kind: registered.kind,
		label: registered.label,
		promptOwnership: registered.capabilities.promptOwnership,
		modelSelection: registered.capabilities.modelSelection,
	}),
);
