import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./helpers.ts";

describe("OMP plugin manifest", () => {
	it("declares the omp.extensions entry documented by core and the file exists", () => {
		const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
			omp?: { extensions?: unknown };
		};
		expect(manifest.omp?.extensions).toEqual(["./src/index.ts"]);
		expect(existsSync(join(ROOT, "src/index.ts"))).toBe(true);
	});
});
