import { afterEach, describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";
import { MAX_RPC_FRAME_BYTES, RpcConnection } from "../src/acp/transport.ts";

const cleanup: RpcConnection[] = [];

afterEach(() => {
	for (const rpc of cleanup.splice(0)) rpc.close(new Error("test teardown"));
});

function connection(): { rpc: RpcConnection; input: PassThrough; output: PassThrough } {
	const input = new PassThrough();
	const output = new PassThrough();
	const rpc = new RpcConnection(input, output);
	cleanup.push(rpc);
	return { rpc, input, output };
}

describe("ACP JSON-RPC transport", () => {
	it("rejects an oversized outbound frame before writing", async () => {
		const { rpc, output } = connection();
		const pending = rpc.request("session/prompt", { text: "x".repeat(MAX_RPC_FRAME_BYTES) });

		await expect(pending).rejects.toThrow(/frame exceeded/);
		expect(rpc.signal.aborted).toBe(false);
		expect(output.readableLength).toBe(0);
	});

	it("closes on an oversized frame and rejects pending requests", async () => {
		const { rpc, input } = connection();
		const pending = rpc.request("session/new");
		input.write("x".repeat(MAX_RPC_FRAME_BYTES + 1));

		await expect(pending).rejects.toThrow(/frame exceeded/);
		await rpc.closed;
	});

	it("closes and rejects every pending request on a malformed error reply", async () => {
		const { rpc, input } = connection();
		const first = rpc.request("session/new");
		const second = rpc.request("session/prompt");
		input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, error: {} })}\n`);

		await expect(first).rejects.toThrow(/Invalid request/);
		await expect(second).rejects.toThrow(/Invalid request/);
		await rpc.closed;
	});

	it("closes on a reply carrying both result and error", async () => {
		const { rpc, input } = connection();
		const pending = rpc.request("session/new");
		input.write(
			`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: {}, error: { code: 1, message: "ambiguous" } })}\n`,
		);

		await expect(pending).rejects.toThrow(/Invalid request/);
		await rpc.closed;
	});
});
