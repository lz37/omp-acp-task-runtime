#!/usr/bin/env bun
/**
 * Verifies the adaptor against the real core task-runtime registry.
 *
 * Requires `OMP_CORE=... bun run link:core` first. Uses a fresh session-owned
 * registry (not the process-global test seam), registers the runtime as an
 * extension owner, checks that a different owner cannot replace the id, and
 * checks that session teardown clears the registration. Does not spawn an ACP
 * process.
 */

import { TaskRuntimeRegistry } from "@oh-my-pi/pi-coding-agent/task/runtime/registry";
import { createAcpTaskRuntime } from "../src/runtime.ts";

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

const owner = "omp-acp-task-runtime/verify-core";
const registry = new TaskRuntimeRegistry();
const runtime = createAcpTaskRuntime();
registry.register(runtime, owner);
const registered = registry.get(runtime.id);
if (!registered) fail(`Core registry did not retain runtime "${runtime.id}"`);

let duplicateRejected = false;
try {
	registry.register(createAcpTaskRuntime(), "other-extension");
} catch {
	duplicateRejected = true;
}
if (!duplicateRejected) fail(`A different owner replaced runtime "${runtime.id}"`);

const cleared = registry.clearExtensions();
if (!cleared.includes(runtime) || registry.get(runtime.id) !== undefined) {
	fail(`Session teardown did not clear runtime "${runtime.id}"`);
}
if (registry.ids().includes(runtime.id)) fail(`Runtime "${runtime.id}" remained selectable after teardown`);

console.log(
	JSON.stringify({
		ids: registry.ids(),
		cleared: cleared.map(entry => entry.id),
		duplicateRejected,
		id: registered.id,
		kind: registered.kind,
		label: registered.label,
		promptOwnership: registered.capabilities.promptOwnership,
		modelSelection: registered.capabilities.modelSelection,
	}),
);
