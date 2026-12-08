import { existsSync } from "node:fs";
import type { ViteUserConfig } from "vitest/config";
import { compiledFile } from "./paths.ts";

/**
 * Narrows a service's Vitest configuration to its capability tests on the
 * compiled output, for the config Stryker loads.
 *
 * `capabilityTests` lists the test source files that hold capability tests,
 * relative to the service.
 */
export function mutationVitestConfig(
	configuration: ViteUserConfig,
	{ capabilityTests }: { capabilityTests: readonly string[] },
) {
	// A renamed or deleted file would otherwise drop out of the run unnoticed,
	// or keep running from an earlier compiled copy.
	const missing = capabilityTests.filter((source) => !existsSync(source));
	if (missing.length > 0)
		throw new Error(`Capability test files not found: ${missing.join(", ")}`);
	// Projects carry their own include; the listed files replace them.
	const { projects: _projects, ...test } = configuration.test ?? {};
	return {
		...configuration,
		test: {
			...test,
			// Untagged files stay out: each one slows every static mutant, and one
			// that throws on import would decide a verdict.
			include: capabilityTests.map(compiledFile),
			// Vitest reads tagsFilter from a config file but types it only as a CLI option.
			tagsFilter: ["scope/capability"],
			// Each test file needs its own module graph; some services turn isolation off.
			isolate: true,
			coverage: { enabled: false },
		},
	};
}
