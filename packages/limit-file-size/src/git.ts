import { execFileSync } from "node:child_process";
import { LimitFileSizeError } from "./error.ts";

// `git ls-files --stage` prefixes tracked entries with their mode, object
// name and stage. It lists untracked entries without them.
const stagedEntry = /^(\d{6}) [0-9a-f]+ \d\t/;
const regularFileModes = new Set(["100644", "100755"]);

/**
 * Lists the cached and untracked, not ignored, files under `root` with one
 * Git call. Skips symlinks and submodules that Git tracks, and the untracked
 * directories that hold nested repositories. Untracked symlinks are left to
 * the measurement, which doesn't follow them.
 */
export function listFiles(root: string): string[] {
	const output = git(root, [
		"ls-files",
		"-z",
		"--stage",
		"--cached",
		"--others",
		"--exclude-standard",
	]);
	const files = new Set<string>();
	for (const record of splitRecords(output)) {
		const entry = stagedEntry.exec(record);
		const path = entry ? record.slice(entry[0].length) : record;
		if (entry && !regularFileModes.has(entry[1])) continue;
		if (path.endsWith("/")) continue;
		files.add(path);
	}
	return [...files.values()];
}

function splitRecords(output: Buffer) {
	const records: string[] = [];
	for (let start = 0; start < output.length; ) {
		const terminator = output.indexOf(0, start);
		const end = terminator === -1 ? output.length : terminator;
		records.push(output.toString("utf8", start, end));
		start = end + 1;
	}
	return records;
}

function git(root: string, args: string[]) {
	try {
		return execFileSync("git", args, {
			cwd: root,
			encoding: "buffer",
			maxBuffer: Number.POSITIVE_INFINITY,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		throw new LimitFileSizeError(
			`git ${args[0]} failed in ${root}: ${describeFailure(error)}`,
		);
	}
}

function describeFailure(error: unknown) {
	if (!(error instanceof Error)) return String(error);
	const stderr = "stderr" in error ? String(error.stderr).trim() : "";
	return stderr || error.message;
}
