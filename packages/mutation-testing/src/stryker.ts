import type { PartialStrykerOptions } from "@stryker-mutator/api/core";

const reports = "reports/mutation";

/** Stryker options shared by every service with capability-scoped mutation testing. */
const options: PartialStrykerOptions = {
	testRunner: "vitest",
	plugins: ["@stryker-mutator/vitest-runner"],
	// Message text is excluded by design; see the capability's messages.ts.
	mutate: ["src/capabilities/**/*.ts", "!src/capabilities/**/messages.ts"],
	coverageAnalysis: "perTest",
	// A static mutant reruns every test file in a new worker. On a busy machine
	// the default 5 s allowance reports some of those survivors as timeouts.
	timeoutMS: 30_000,
	// Compiles the instrumented source inside the sandbox (ADR 0016).
	buildCommand: "wallpaperdb-mutation-compile src",
	// Vitest's configuration selects the tests. Stryker's testFiles option would
	// activate static mutants after import and let them survive.
	vitest: { configFile: "vitest.mutation.config.ts", related: false },
	// The sandbox needs the compiled tests, not the rest of dist.
	ignorePatterns: [
		"/coverage",
		"/dist/*",
		"!/dist/compiled",
		"/dist/compiled/src",
	],
	reporters: ["json", "html", "progress"],
	jsonReporter: { fileName: `${reports}/mutation.json` },
	htmlReporter: { fileName: `${reports}/mutation.html` },
};

export default options;
