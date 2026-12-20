// Coverage-v8 parses every report in NODE_V8_COVERAGE after each test file, and
// Node writes its report non-atomically while exiting. A signal that lands on an
// exiting test-only Node program would leave a truncated report there, so those
// programs run without the collector. Production entry points keep it.
const collectorVariable = "NODE_V8_COVERAGE";

export const uncoveredNodeShebang = `#!/usr/bin/env -S -u ${collectorVariable} node`;

export function uncovered(command: readonly string[]): string[] {
	return ["env", "-u", collectorVariable, ...command];
}

/** Node copies its own collector into a child env that omits it, so clear it instead. */
export function withoutCoverage(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return { ...env, [collectorVariable]: "" };
}

/** Restores the collector for a production child started by an uncovered program. */
export function productionCoverage(
	env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const collector = env[collectorVariable];
	return collector ? { [collectorVariable]: collector } : {};
}
