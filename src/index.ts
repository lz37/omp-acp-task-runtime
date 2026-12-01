/**
 * OMP extension entry: registers the thin ACP external task runtime.
 *
 * The runtime id is `"acp"`; select it with a `task.runtimes` profile
 * (`type: acp`) or agent frontmatter `runtime: <profile>`.
 */

import type { TaskRuntimeExtensionApi } from "./core.ts";
import { createAcpTaskRuntime } from "./runtime.ts";

export { ACP_TASK_RUNTIME_CAPABILITIES, createAcpTaskRuntime } from "./runtime.ts";
export type { AcpTaskRuntimeOptions } from "./runtime.ts";

export default function acpTaskRuntimeExtension(pi: TaskRuntimeExtensionApi): void {
	if (typeof pi.registerTaskRuntime !== "function") {
		throw new Error(
			"omp-acp-task-runtime requires OMP core with pi.registerTaskRuntime " +
				"(feat/external-task-runtime, 19.4.1 or newer). Upgrade OMP or remove this extension.",
		);
	}
	pi.registerTaskRuntime(createAcpTaskRuntime());
}
