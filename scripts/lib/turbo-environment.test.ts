import { describe, expect, it } from "vitest";
import { functionalDetailTests } from "../test-tags.ts";
import { isolatedTurboEnvironment } from "./turbo-environment.ts";

describe("isolated Turbo fixture environment", functionalDetailTests, () => {
	it("drops every inherited TURBO_* variable and keeps the rest", () => {
		const environment = isolatedTurboEnvironment({
			PATH: "/bin",
			HOME: "/home/example",
			TURBO_FORCE: "true",
			TURBO_CACHE: "remote:rw",
			TURBO_REMOTE_ONLY: "true",
			TURBO_TEAM: "team",
			TURBO_TOKEN: "secret",
			TURBO_API: "https://cache.example",
		});
		expect(environment).toEqual({
			PATH: "/bin",
			HOME: "/home/example",
			TURBO_TELEMETRY_DISABLED: "1",
		});
	});

	it("applies explicit overrides after scrubbing", () => {
		expect(
			isolatedTurboEnvironment(
				{ PATH: "/bin", TURBO_FORCE: "true" },
				{ PATH: "/fixture/bin", TURBO_LOG_ORDER: "stream" },
			),
		).toEqual({
			PATH: "/fixture/bin",
			TURBO_TELEMETRY_DISABLED: "1",
			TURBO_LOG_ORDER: "stream",
		});
	});
});
