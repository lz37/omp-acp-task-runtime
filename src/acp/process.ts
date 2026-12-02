/**
 * ACP child-process lifecycle: argv spawn (never a shell), process-group control,
 * bounded stderr capture, and environment hygiene.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { RpcConnection } from "./transport.ts";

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

/** How much of the parent environment the remote agent inherits. */
export type InheritEnv = boolean | string[];

/**
 * Builds the child environment:
 * - inherits the parent env (stripping OMP/PI internals) by default;
 * - `false` gives only a safe baseline;
 * - an array gives the safe baseline plus those named parent variables;
 * - profile `env` is applied last.
 */
export function buildChildEnv(
	inheritEnv: InheritEnv | undefined,
	profileEnv: Record<string, string> | undefined,
	parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	const allowlist = Array.isArray(inheritEnv);
	// Full inheritance only. Array mode is an allowlist: the safe baseline plus
	// explicitly named parent variables, never the unfiltered parent env.
	if (inheritEnv !== false && !allowlist) {
		for (const [key, value] of Object.entries(parentEnv)) {
			if (value === undefined) continue;
			if (isStrippedEnvKey(key)) continue;
			env[key] = value;
		}
	}
	if (inheritEnv === false || allowlist) {
		for (const key of SAFE_BASELINE_KEYS) {
			if (env[key] !== undefined || isStrippedEnvKey(key)) continue;
			const value = parentEnv[key];
			if (value !== undefined) env[key] = value;
		}
	}
	if (allowlist) {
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

	/** SIGTERM, wait, then SIGKILL. Idempotent and safe after exit. */
	async terminate(graceMs: number, escalateMs = 2_000): Promise<void> {
		if (this.#exited) return;
		this.killGroup("SIGTERM");
		if ((await this.waitExit(graceMs)) !== undefined) return;
		this.killGroup("SIGKILL");
		await this.waitExit(escalateMs);
	}
}
