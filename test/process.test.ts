import { describe, expect, it } from "bun:test";
import { buildChildEnv } from "../src/acp/process.ts";

describe("ACP child environment", () => {
	it("builds allowlist mode from the safe baseline plus filtered explicit names only", () => {
		const env = buildChildEnv(
			["ALLOWED_EXTRA", "OMP_AUTH_TOKEN", "PI_SESSION_ID", "OMP_HUB_SOCKET"],
			{ PROFILE_KEY: "profile" },
			{
				PATH: "/bin",
				HOME: "/home/example",
				LANG: "C",
				ALLOWED_EXTRA: "allowed",
				UNRELATED_SECRET: "unrelated",
				OMP_AUTH_TOKEN: "token",
				PI_SESSION_ID: "session",
				OMP_HUB_SOCKET: "/tmp/socket",
			},
		);

		expect(env).toMatchObject({
			PATH: "/bin",
			HOME: "/home/example",
			LANG: "C",
			ALLOWED_EXTRA: "allowed",
			PROFILE_KEY: "profile",
		});
		for (const key of ["UNRELATED_SECRET", "OMP_AUTH_TOKEN", "PI_SESSION_ID", "OMP_HUB_SOCKET"]) {
			expect(env[key]).toBeUndefined();
		}
	});

	it("strips OMP/PI internals when inheriting the full environment", () => {
		const env = buildChildEnv(true, undefined, {
			PATH: "/bin",
			KEEP: "yes",
			OMP_AUTH_TOKEN: "token",
			PI_HUB_URL: "http://hub",
			CUSTOM_TOKEN: "kept",
		});

		expect(env).toMatchObject({ PATH: "/bin", KEEP: "yes", CUSTOM_TOKEN: "kept" });
		expect(env.OMP_AUTH_TOKEN).toBeUndefined();
		expect(env.PI_HUB_URL).toBeUndefined();
	});

	it("gives only the safe baseline when inheritance is disabled", () => {
		const env = buildChildEnv(false, undefined, { PATH: "/bin", HOME: "/home/example", UNRELATED: "x" });

		expect(env).toMatchObject({ PATH: "/bin", HOME: "/home/example" });
		expect(env.UNRELATED).toBeUndefined();
	});
});
