import { globSync, readFileSync } from "node:fs";
import type { ViteUserConfig } from "vitest/config";
import { compiledExtensions, compiledFile } from "./paths.ts";

const capabilityTag = "scope/capability";
// Tests carry the tag through the capabilityTests options of a service's
// test/helpers/tags.ts. A test that names the tag itself must not drop out.
const tagged = new RegExp(`\\bcapabilityTests\\b|${capabilityTag}`);
const testFileGlob = `test/**/*.test.{${Object.keys(compiledExtensions).join(",")}}`;

/**
 * Narrows a service's Vitest configuration to its capability tests, compiled
 * for mutation testing.
 */
export function mutationVitestConfig(configuration: ViteUserConfig) {
	// Untagged files stay out: each would slow every mutant in module-level
	// code, and one that throws on import would decide a verdict.
	const capabilityTestFiles = globSync(testFileGlob)
		.filter((file) => tagged.test(readFileSync(file, "utf8")))
		.sort();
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
			// Each test file needs its own module graph; some services turn isolation off.
			isolate: true,
			coverage: { enabled: false },
		},
	};
}
