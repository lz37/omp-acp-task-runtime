import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpProcess } from "../src/acp/process.ts";
import { waitFor } from "./helpers.ts";

const cleanup: Array<() => void> = [];

afterEach(() => {
	for (const task of cleanup.splice(0).reverse()) task();
});

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("ACP process termination", () => {
	it.skipIf(process.platform === "win32")("kills same-group children after the leader exits", async () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-process-group-"));
		const pidFile = join(dir, "grandchild.pid");
		const script = join(dir, "leader.ts");
		writeFileSync(
			script,
			[
				'import { spawn } from "node:child_process";',
				'import { writeFileSync } from "node:fs";',
				'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
				`writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
				"process.exit(0);",
			].join("\n"),
		);

		const proc = AcpProcess.spawn({
			command: process.execPath,
			args: [script],
			cwd: dir,
			env: process.env,
			stderrLimitBytes: 4_096,
		});
		let grandchild: number | undefined;
		cleanup.push(() => {
			const leader = proc.child.pid;
			if (leader !== undefined) {
				try {
					process.kill(-leader, "SIGKILL");
				} catch {
					// Already gone.
				}
			}
			if (grandchild !== undefined && alive(grandchild)) {
				try {
					process.kill(grandchild, "SIGKILL");
				} catch {
					// Already gone.
				}
			}
			rmSync(dir, { recursive: true, force: true });
		});

		await proc.exit;
		await waitFor(() => existsSync(pidFile), 5_000, "grandchild pid file");
		grandchild = Number(readFileSync(pidFile, "utf8"));
		expect(grandchild).toBeGreaterThan(0);
		expect(alive(grandchild)).toBe(true);

		expect(await proc.terminate(500, 2_000)).toBe("terminated");
		expect(await proc.terminate(500, 2_000)).toBe("exited");

		await waitFor(() => !alive(grandchild!), 5_000, "process group termination");
		expect(alive(grandchild)).toBe(false);
	});

	it("reports confirmed termination after killing the group", async () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-process-status-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const proc = AcpProcess.spawn({
			command: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000)"],
			cwd: dir,
			env: process.env,
			stderrLimitBytes: 4_096,
		});

		expect(await proc.terminate(500, 2_000)).toBe("terminated");
	});

	it("reports exited when the group is already gone", async () => {
		const dir = mkdtempSync(join(tmpdir(), "acp-process-exited-"));
		cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
		const proc = AcpProcess.spawn({
			command: process.execPath,
			args: ["-e", "process.exit(0)"],
			cwd: dir,
			env: process.env,
			stderrLimitBytes: 4_096,
		});

		await proc.exit;
		expect(await proc.terminate(100, 500)).toBe("exited");
	});
});
