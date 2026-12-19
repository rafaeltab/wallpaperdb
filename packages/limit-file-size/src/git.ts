import { execFileSync } from "node:child_process";
import { LimitFileSizeError } from "./error.ts";

// `git ls-files --stage` prefixes tracked entries with their mode, object
// name and stage. It lists untracked entries without them.
const stagedEntry = /^(\d{6}) [0-9a-f]+ \d\t/;
const regularFileModes = new Set(["100644", "100755"]);
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface ListedFile {
	/** The path, with any bytes that aren't valid UTF-8 replaced by U+FFFD. */
	readonly path: string;
	/** The path with bytes outside printable ASCII escaped, when it isn't valid UTF-8. */
	readonly invalid?: string;
	/** The raw path bytes, when it isn't valid UTF-8. */
	readonly bytes?: Buffer;
}

/**
 * Lists the cached and untracked files under `root` with one Git call,
 * leaving out ignored files unless `includeIgnored` is set. Skips symlinks
 * and submodules that Git tracks, and the untracked directories that hold
 * nested repositories. Untracked symlinks are left to the measurement, which
 * doesn't follow them.
 */
export function listFiles(root: string, includeIgnored = false): ListedFile[] {
	const output = git(root, [
		"ls-files",
		"-z",
		"--stage",
		"--cached",
		"--others",
		...(includeIgnored ? [] : ["--exclude-standard"]),
	]);
	const files = new Map<string, ListedFile>();
	for (const record of splitRecords(output)) {
		const entry = stagedEntry.exec(record.toString("latin1"));
		const bytes = entry ? record.subarray(entry[0].length) : record;
		if (entry && !regularFileModes.has(entry[1])) continue;
		if (bytes.at(-1) === 0x2f) continue;
		// Latin-1 maps each byte to one character, so the key is lossless.
		files.set(bytes.toString("latin1"), decodePath(bytes));
	}
	return [...files.values()];
}

function splitRecords(output: Buffer) {
	const records: Buffer[] = [];
	for (let start = 0; start < output.length; ) {
		const terminator = output.indexOf(0, start);
		const end = terminator === -1 ? output.length : terminator;
		records.push(output.subarray(start, end));
		start = end + 1;
	}
	return records;
}

function decodePath(bytes: Buffer): ListedFile {
	try {
		return { path: strictUtf8.decode(bytes) };
	} catch {
		return {
			path: bytes.toString("utf8"),
			invalid: escapeBytes(bytes),
			bytes,
		};
	}
}

function escapeBytes(bytes: Buffer) {
	let escaped = "";
	for (const byte of bytes) {
		escaped +=
			byte >= 0x20 && byte < 0x7f && byte !== 0x5c
				? String.fromCharCode(byte)
				: `\\x${byte.toString(16).padStart(2, "0")}`;
	}
	return escaped;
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
