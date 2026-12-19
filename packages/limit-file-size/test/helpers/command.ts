import { spawnSync } from "node:child_process";
import path from "node:path";
import { gitEnvironment } from "./repository.ts";

const executable = path.join(
	import.meta.dirname,
	"../../bin/limit-file-size.ts",
);

/** Runs the executable as a separate Node process. */
export function run(cwd: string, ...args: string[]) {
	const result = spawnSync(process.execPath, [executable, ...args], {
		cwd,
		env: gitEnvironment,
		encoding: "utf8",
		timeout: 30_000,
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}
