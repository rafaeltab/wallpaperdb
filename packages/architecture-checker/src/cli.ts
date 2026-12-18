import fs from "node:fs";
import path from "node:path";
import { checkApplication } from "./application.ts";
import { checkWorkspaces } from "./workspaces.ts";

export interface CliResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** The nearest directory at or above `start` that holds pnpm-workspace.yaml. */
export function findRepositoryRoot(start: string): string | undefined {
	let directory = path.resolve(start);
	while (!fs.existsSync(path.join(directory, "pnpm-workspace.yaml"))) {
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
	return directory;
}

const usage =
	"Usage: wallpaperdb-check-architecture <apps/<application>|packages/<package>>\n       wallpaperdb-check-architecture --workspaces";

function result(errors: readonly string[], success: string): CliResult {
	return errors.length > 0
		? { exitCode: 1, stdout: "", stderr: errors.join("\n") }
		: { exitCode: 0, stdout: success, stderr: "" };
}

/**
 * Runs one check from the command line. A workspace path is resolved against
 * the repository root found above `cwd`; `--workspaces` checks every workspace.
 */
export function runCli(args: readonly string[], cwd: string): CliResult {
	const repo = findRepositoryRoot(cwd);
	if (args.length !== 1 || repo === undefined) {
		return {
			exitCode: 1,
			stdout: "",
			stderr:
				repo === undefined
					? `No pnpm-workspace.yaml found at or above ${cwd}`
					: usage,
		};
	}
	if (args[0] === "--workspaces") {
		const { errors, checked } = checkWorkspaces(repo);
		return result(
			errors,
			`Architecture checks configured for ${checked} backend applications and capability packages.`,
		);
	}
	return result(
		checkApplication(repo, args[0]),
		`${path.basename(args[0])} architecture: public capability entries, inward dependencies and acyclicity verified.`,
	);
}
