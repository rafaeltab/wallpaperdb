import type { PartialStrykerOptions } from "@stryker-mutator/api/core";
import { mutationOutput } from "./paths.ts";

const reports = "reports/mutation";

/** Stryker options shared by every service with capability-scoped mutation testing. */
const options: PartialStrykerOptions = {
	testRunner: "vitest",
	plugins: [
		"@stryker-mutator/vitest-runner",
		import.meta.resolve("./name-ignorer.ts"),
	],
	// Telemetry names and service keys are not behaviour a test asserts.
	ignorers: ["names"],
	// User-facing text belongs in a capability's messages.ts; tests do not assert it.
	mutate: ["src/capabilities/**/*.ts", "!src/capabilities/**/messages.ts"],
	coverageAnalysis: "perTest",
	// Stryker defaults to a worker per core, each loading the whole service.
	// Four keeps a run from crowding out other work on a developer machine.
	concurrency: 4,
	// A static mutant reruns every test file in a new worker. On a busy machine
	// the default 5 s allowance reports some of those survivors as timeouts.
	timeoutMS: 30_000,
	// Compiles the instrumented source inside the sandbox (ADR 0016).
	buildCommand: "wallpaperdb-mutation-compile src",
	// Vitest's configuration selects the tests. Stryker's testFiles option would
	// activate static mutants after import and let them survive. Tests import
	// compiled output, so Vitest cannot relate them to the mutated source files.
	vitest: { configFile: "vitest.mutation.config.ts", related: false },
	// The sandbox needs the compiled tests and compiles its own source.
	ignorePatterns: [
		"/coverage",
		"/dist/*",
		`!/${mutationOutput}`,
		`/${mutationOutput}/src`,
	],
	reporters: ["json", "html", "progress"],
	jsonReporter: { fileName: `${reports}/mutation.json` },
	htmlReporter: { fileName: `${reports}/mutation.html` },
};

export default options;
