import { describe, expect, it } from "bun:test";
import { buildChildEnv } from "../src/acp/process.ts";
import { parseAcpProfile } from "../src/profile.ts";

describe("ACP child environment", () => {
	it("defaults to the safe baseline and never inherits unrelated provider or internal keys", () => {
		const profile = parseAcpProfile({ id: "agy", runtimeId: "acp", options: { command: "bun" } });
		const env = buildChildEnv(profile.options.inheritEnv, profile.options.env, {
			PATH: "/bin",
			HOME: "/home/example",
			LANG: "C",
			OPENAI_API_KEY: "provider-secret",
			ANTHROPIC_API_KEY: "provider-secret",
			UNRELATED_SECRET: "unrelated",
			OMP_AUTH_TOKEN: "token",
			PI_SESSION_ID: "session",
		});

		expect(env).toMatchObject({ PATH: "/bin", HOME: "/home/example", LANG: "C" });
		for (const key of [
			"OPENAI_API_KEY",
			"ANTHROPIC_API_KEY",
			"UNRELATED_SECRET",
			"OMP_AUTH_TOKEN",
			"PI_SESSION_ID",
		]) {
			expect(env[key]).toBeUndefined();
		}
	});

	it("adds only explicit allowlist names and still filters OMP/PI internals", () => {
		const profile = parseAcpProfile({
			id: "agy",
			runtimeId: "acp",
			options: {
				command: "bun",
				inheritEnv: ["ALLOWED_EXTRA", "OPENAI_API_KEY", "OMP_AUTH_TOKEN", "PI_SESSION_ID", "OMP_HUB_SOCKET"],
			},
		});
		const env = buildChildEnv(profile.options.inheritEnv, { PROFILE_KEY: "profile" }, {
			PATH: "/bin",
			ALLOWED_EXTRA: "allowed",
			OPENAI_API_KEY: "explicitly-allowed-provider",
			UNRELATED_SECRET: "unrelated",
			OMP_AUTH_TOKEN: "token",
			PI_SESSION_ID: "session",
			OMP_HUB_SOCKET: "/tmp/socket",
		});

		expect(env).toMatchObject({
			PATH: "/bin",
			ALLOWED_EXTRA: "allowed",
			OPENAI_API_KEY: "explicitly-allowed-provider",
			PROFILE_KEY: "profile",
		});
		for (const key of ["UNRELATED_SECRET", "OMP_AUTH_TOKEN", "PI_SESSION_ID", "OMP_HUB_SOCKET"]) {
			expect(env[key]).toBeUndefined();
		}
	});

	it("keeps inheritEnv: false equivalent to the baseline", () => {
		const env = buildChildEnv(false, undefined, { PATH: "/bin", HOME: "/home/example", UNRELATED: "x" });

		expect(env).toMatchObject({ PATH: "/bin", HOME: "/home/example" });
		expect(env.UNRELATED).toBeUndefined();
	});

	it("defaults profiles to the baseline and rejects full inheritance", () => {
		const profile = { id: "agy", runtimeId: "acp", options: { command: "bun" } };

		expect(parseAcpProfile(profile).options.inheritEnv).toBe(false);
		expect(
			parseAcpProfile({ ...profile, options: { command: "bun", inheritEnv: ["HTTPS_PROXY"] } }).options.inheritEnv,
		).toEqual(["HTTPS_PROXY"]);
		expect(() =>
			parseAcpProfile({ ...profile, options: { command: "bun", inheritEnv: true } }),
		).toThrow(/inheritEnv: true.*not supported in v1/);
	});
});
