import type { ViteUserConfig } from "vitest/config";

interface MutationOptions {
	/** Test source files that can hold capability tests, relative to the service. */
	capabilityTests: readonly string[];
}

const compiled = (source: string) =>
	`dist/compiled/${source.replace(/\.(m?)ts$/, ".$1js")}`;

/**
 * Narrows a service's test configuration to its capability tests on the
 * compiled output, for the Vitest config Stryker loads.
 */
export function capabilityMutation(
	configuration: ViteUserConfig,
	{ capabilityTests }: MutationOptions,
) {
	const { projects: _projects, ...test } = configuration.test ?? {};
	return {
		...configuration,
		test: {
			...test,
			// Untagged files stay out: each one slows every static mutant, and one
			// that throws on import would decide a verdict.
			include: capabilityTests.map(compiled),
			// Vitest reads tagsFilter from a config file but types it only as a CLI option.
			tagsFilter: ["scope/capability"],
			// Each test file needs its own module graph; some services turn isolation off.
			isolate: true,
			coverage: { enabled: false },
		},
	};
}
