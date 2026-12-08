import { globSync, readFileSync } from "node:fs";
import type { ViteUserConfig } from "vitest/config";
import { compiledExtensions, compiledFile } from "./paths.ts";

const capabilityTag = "scope/capability";
// Tests carry the tag through the capabilityTests options of a service's
// test/helpers/tags.ts, or name it themselves.
const tagged = new RegExp(`\\bcapabilityTests\\b|${capabilityTag}`);
const testFiles = `{src,test}/**/*.test.{${Object.keys(compiledExtensions).join(",")}}`;

/**
 * Narrows a service's Vitest configuration to its capability tests, compiled
 * for mutation testing. Vitest selects the tests; Stryker's testFiles option
 * would let mutants in module-level code survive.
 */
export function mutationVitestConfig(configuration: ViteUserConfig) {
	// Untagged files stay out: each would slow every mutant in module-level
	// code, and one that throws on import would decide a verdict.
	const capabilityTestFiles = globSync(testFiles).filter((file) =>
		tagged.test(readFileSync(file, "utf8")),
	);
	if (capabilityTestFiles.length === 0)
		throw new Error(`No test file is tagged ${capabilityTag}`);
	// Projects carry their own include; the capability test files replace them.
	const { projects: _projects, ...test } = configuration.test ?? {};
	return {
		...configuration,
		test: {
			...test,
			include: capabilityTestFiles.map(compiledFile),
			// Vitest reads tagsFilter from a config file but types it only as a CLI option.
			tagsFilter: [capabilityTag],
			isolate: true,
			coverage: { enabled: false },
		},
	};
}
