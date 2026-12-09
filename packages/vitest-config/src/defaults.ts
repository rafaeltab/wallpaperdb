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

// Native backend test builds execute these first-party packages from their published build paths.
export const compiledDependencySources = [
	"**/packages/{asset-core,auth,config,connections,events,factory-adapter-git,factory-adapter-github,factory-adapter-store,factory-adapter-t3,factory-capabilities,factory-frontend,factory-http-contract,factory-platform,openapi,profile-markdown,telemetry,url-ipv4-resolver}/dist/src/**/*.{js,mjs}",
];
