import { fileURLToPath } from "node:url";
import type { ViteUserConfig } from "vitest/config";

/** Shared policy without a runtime dependency on a particular Vitest installation. */
export const defaults = {
	test: {
		allowOnly: false,
		passWithNoTests: false,
		retry: 0,
		expect: { requireAssertions: true },
		silent: "passed-only",
		slowTestThreshold: 10000,
		coverage: {
			reporter: [
				fileURLToPath(new URL("./repo-relative-json.js", import.meta.url)),
				"html",
				"lcov",
				"json-summary",
			],
		},
	},
} satisfies ViteUserConfig;
