/**
 * Real core contract re-exports.
 *
 * These are type-only imports from the OMP core task-runtime package at the
 * commit recorded in README. They are erased at runtime: the extension never
 * imports core JavaScript, so it loads in a compiled OMP binary and in tests
 * without the core package installed.
 *
 * Typecheck requires `OMP_CORE` to be linked (see `bun run link:core`).
 */

export type {
	TaskRuntime,
	TaskRuntimeAgentCancelRequest,
	TaskRuntimeAgentCancelResult,
	TaskRuntimeAgentControl,
	TaskRuntimeAgentControlGrant,
	TaskRuntimeAgentDeliveryResult,
	TaskRuntimeAgentSendRequest,
	TaskRuntimeAgentSummary,
	TaskRuntimeAgentTaskRequest,
	TaskRuntimeAgentWaitRequest,
	TaskRuntimeAgentWaitResult,
	TaskRuntimeBinding,
	TaskRuntimeCapabilities,
	TaskRuntimeControlOperation,
	TaskRuntimeEvent,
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
} from "@oh-my-pi/pi-coding-agent/task/runtime/types";

import type { TaskRuntime } from "@oh-my-pi/pi-coding-agent/task/runtime/types";

/**
 * The two extension-API methods this adaptor uses. Core's `ExtensionAPI`
 * exposes them; keeping the surface structural avoids typechecking core's
 * entire extension graph (which is authored for Bun's extensionless imports).
 * `TaskRuntime` itself is imported from core, so the runtime object is checked
 * against the real contract.
 */
export interface TaskRuntimeExtensionApi {
	registerTaskRuntime(runtime: TaskRuntime): void;
	unregisterTaskRuntime?(id: string): void;
}
