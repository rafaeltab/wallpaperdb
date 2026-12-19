import { spawnSync } from "node:child_process";
import path from "node:path";
import { gitEnvironment } from "./repository.ts";

const executable = path.join(
	import.meta.dirname,
	"../../bin/limit-file-size.ts",
);

// Inherited colour settings, or a pull request job's GITHUB_BASE_REF, which
// would change what `--since` means.
const ignored = new Set(["NO_COLOR", "FORCE_COLOR", "GITHUB_BASE_REF"]);
const environment = Object.fromEntries(
	Object.entries(gitEnvironment).filter(([name]) => !ignored.has(name)),
);

/** Runs the executable with its output piped, so not to a terminal. */
export function run(cwd: string, ...args: string[]) {
	return runWith({}, cwd, ...args);
}

/** Runs the executable with extra environment variables. */
export function runWith(
	env: Record<string, string>,
	cwd: string,
	...args: string[]
) {
	const result = spawnSync(process.execPath, [executable, ...args], {
		cwd,
		env: { ...environment, ...env },
		encoding: "utf8",
		timeout: 30_000,
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}
