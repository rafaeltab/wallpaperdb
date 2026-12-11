/**
 * Environment for a Turbo run inside a test fixture. Fixture runs assert their
 * own local cache behaviour, so they must not inherit the caller's Turbo
 * configuration: CI exports TURBO_* variables (remote cache, team, token, force,
 * cache mode) that would bypass or redirect the fixture's local cache.
 */
export function isolatedTurboEnvironment(
	base: NodeJS.ProcessEnv,
	overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
	const environment: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(base)) {
		if (!key.startsWith("TURBO_")) environment[key] = value;
	}
	return { ...environment, TURBO_TELEMETRY_DISABLED: "1", ...overrides };
}
