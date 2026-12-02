/**
 * ACP child-process lifecycle: argv spawn (never a shell), process-group control,
 * bounded stderr capture, and environment hygiene.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { RpcConnection } from "./transport.ts";

/** How a process-group termination concluded. `signalled` means escalation was sent but the group was still visible. */
export type AcpTerminationStatus = "exited" | "terminated" | "signalled";

/** Exit information for a terminated ACP peer. */
export interface ExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
}

/** Bounded UTF-8 text capture used for stderr diagnostics. */
export class RingBuffer {
	readonly limitBytes: number;
	#chunks: string[] = [];
	#bytes = 0;

	constructor(limitBytes: number) {
		this.limitBytes = limitBytes;
	}

	append(text: string): void {
		if (text.length === 0) return;
		this.#chunks.push(text);
		this.#bytes += Buffer.byteLength(text, "utf8");
		while (this.#bytes > this.limitBytes && this.#chunks.length > 0) {
			const removed = this.#chunks.shift();
			if (removed === undefined) break;
			this.#bytes -= Buffer.byteLength(removed, "utf8");
		}
	}

	text(): string {
		return this.#chunks.join("");
	}

	get bytes(): number {
		return this.#bytes;
	}
}

/** Environment variables that must never leak into a remote agent. */
const STRIPPED_ENV_KEYS: Record<string, true> = {
	PI_BLOCKED_AGENT: true,
	PI_SESSION_ID: true,
	PI_AGENT_ID: true,
	PI_HUB_URL: true,
	PI_CONFIG_DIR: true,
	OMP_SESSION_ID: true,
	OMP_AGENT_ID: true,
	OMP_AUTH_TOKEN: true,
	OMP_HUB_SOCKET: true,
	OMP_IPC_SOCKET: true,
};

/** A stripped key pattern for token/socket/IPC values. */
const STRIPPED_ENV_PATTERN = /^(PI|OMP)_.*(TOKEN|SECRET|SOCKET|IPC)/i;

function isStrippedEnvKey(key: string): boolean {
	return STRIPPED_ENV_KEYS[key] === true || STRIPPED_ENV_PATTERN.test(key);
}

/** Minimal environment needed by a CLI when `inheritEnv: false` or an allowlist is used. */
const SAFE_BASELINE_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TERM",
	"COLORTERM",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"XDG_RUNTIME_DIR",
];

/** How much of the parent environment the remote agent inherits (v1: allowlist only). */
export type InheritEnv = false | readonly string[];

/**
 * Builds the child environment:
 * - always starts from the safe CLI baseline and never copies the full parent
 *   environment (v1 requires allowlist behavior);
 * - an array adds those named parent variables, filtered by the same OMP/PI and
 *   token/secret/socket/IPC strip rules;
 * - profile `env` is applied last.
 */
export function buildChildEnv(
	inheritEnv: InheritEnv | undefined,
	profileEnv: Record<string, string> | undefined,
	parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of SAFE_BASELINE_KEYS) {
		if (isStrippedEnvKey(key)) continue;
		const value = parentEnv[key];
		if (value !== undefined) env[key] = value;
	}
	if (Array.isArray(inheritEnv)) {
		for (const key of inheritEnv) {
			if (isStrippedEnvKey(key)) continue;
			const value = parentEnv[key];
			if (value !== undefined) env[key] = value;
		}
	}
	for (const [key, value] of Object.entries(profileEnv ?? {})) {
		env[key] = value;
	}
	return env;
}

export interface AcpProcessOptions {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	stderrLimitBytes?: number;
}

/** A spawned ACP peer plus its JSON-RPC connection. */
export class AcpProcess {
	readonly child: ChildProcess;
	readonly rpc: RpcConnection;
	readonly stderr: RingBuffer;
	readonly exit: Promise<ExitInfo>;
	#exited = false;

	private constructor(child: ChildProcess, stderrLimitBytes: number) {
		this.child = child;
		this.stderr = new RingBuffer(stderrLimitBytes);
		const stdin = child.stdin;
		const stdout = child.stdout;
		const stderr = child.stderr;
		if (!stdin || !stdout || !stderr) {
			child.kill("SIGKILL");
			throw new Error("ACP process was spawned without piped stdio");
		}
		this.rpc = new RpcConnection(stdout, stdin);
		stderr.setEncoding("utf8");
		stderr.on("data", (chunk: string) => this.stderr.append(chunk));

		const exited = Promise.withResolvers<ExitInfo>();
		child.once("exit", (code, signal) => {
			this.#exited = true;
			exited.resolve({ code, signal });
		});
		child.once("error", error => {
			this.stderr.append(`\n[spawn error] ${error.message}\n`);
			if (!this.#exited) {
				this.#exited = true;
				exited.resolve({ code: null, signal: null });
			}
		});
		this.exit = exited.promise;
	}

	static spawn(options: AcpProcessOptions): AcpProcess {
		const child = spawn(options.command, options.args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
			// Own process group on POSIX so cancellation can signal the whole tree.
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		return new AcpProcess(child, options.stderrLimitBytes ?? 64 * 1024);
	}

	/** Signals the entire process group when possible, else the child. */
	killGroup(signal: NodeJS.Signals): void {
		const pid = this.child.pid;
		if (pid === undefined) return;
		if (process.platform !== "win32") {
			try {
				process.kill(-pid, signal);
				return;
			} catch {
				// Fall through to the direct child.
			}
		}
		try {
			this.child.kill(signal);
		} catch {
			// Already gone.
		}
	}

	/** Whether any process in this leader's process group still exists. */
	#groupAlive(pid: number): boolean {
		try {
			process.kill(-pid, 0);
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "EPERM";
		}
	}

	/** Poll until the process group is empty or the deadline expires. */
	async #waitGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (this.#groupAlive(pid)) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return false;
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, Math.min(25, remaining));
			await promise;
		}
		return true;
	}

	/** Resolves with exit info, or `undefined` when the deadline expires first. */
	async waitExit(timeoutMs: number): Promise<ExitInfo | undefined> {
		if (this.#exited) return this.exit;
		const { promise, resolve } = Promise.withResolvers<ExitInfo | undefined>();
		const timer = setTimeout(() => resolve(undefined), timeoutMs);
		void this.exit.then(info => {
			clearTimeout(timer);
			resolve(info);
		});
		return promise;
	}

	/** SIGTERM, wait, then SIGKILL. Covers the whole group on POSIX, not just the leader. */
	async terminate(graceMs: number, escalateMs = 2_000): Promise<AcpTerminationStatus> {
		const pid = this.child.pid;
		if (pid === undefined) return "exited";
		if (process.platform === "win32") {
			if (this.#exited) return "exited";
			this.killGroup("SIGTERM");
			if ((await this.waitExit(graceMs)) !== undefined) return "terminated";
			this.killGroup("SIGKILL");
			return (await this.waitExit(escalateMs)) !== undefined ? "terminated" : "signalled";
		}
		// A group leader may exit while same-group children keep running; the
		// leader's exit alone is not termination of the runtime.
		if (!this.#groupAlive(pid)) return "exited";
		this.killGroup("SIGTERM");
		if (await this.#waitGroupExit(pid, graceMs)) return "terminated";
		this.killGroup("SIGKILL");
		return (await this.#waitGroupExit(pid, escalateMs)) ? "terminated" : "signalled";
	}
}
