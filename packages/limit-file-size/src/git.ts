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
	readonly untracked?: boolean;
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
		files.set(bytes.toString("latin1"), {
			...decodePath(bytes),
			untracked: entry === null,
		});
	}
	return [...files.values()];
}

export interface StagedChange extends ListedFile {
	/** The staged blob, or undefined when the path isn't a staged regular file. */
	readonly blob?: string;
}

// `git diff --raw` reports `:<old mode> <new mode> <old id> <new id> <status>`.
const rawChange = /^:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) ([A-Z])\d*$/;

/**
 * Lists the paths under `root` whose index entry differs from `HEAD`, with
 * the blob of each one staged as a regular file. Unmerged paths are left out.
 */
export function listStaged(root: string): StagedChange[] {
	const records = splitRecords(
		git(root, [
			"diff",
			"--cached",
			"--raw",
			"-z",
			"--no-renames",
			"--no-abbrev",
			"--relative",
		]),
	);
	const changes: StagedChange[] = [];
	for (let index = 0; index + 1 < records.length; index += 2) {
		const [, mode, blob, status] =
			rawChange.exec(records[index].toString("latin1")) ?? [];
		const path = decodePath(records[index + 1]);
		if (status === "U") continue;
		changes.push(
			status === "D" || mode === undefined || !regularFileModes.has(mode)
				? path
				: { ...path, blob },
		);
	}
	return changes;
}

/**
 * Reads blobs through one `git cat-file --batch` process, in the order
 * given.
 */
export function readBlobs(root: string, blobs: readonly string[]): Buffer[] {
	return catFile(root, blobs).map((content, index) => {
		if (content === undefined) {
			throw new LimitFileSizeError(
				`git cat-file cannot read blob ${blobs[index]}`,
			);
		}
		return content;
	});
}

/** The staged content of `path`, relative to `root`, if it is staged. */
export function readStaged(root: string, path: string) {
	return catFile(root, [`:./${path}`])[0];
}

function catFile(root: string, names: readonly string[]) {
	if (names.length === 0) return [];
	const output = git(root, ["cat-file", "--batch"], `${names.join("\n")}\n`);
	const contents: (Buffer | undefined)[] = [];
	let start = 0;
	for (const _name of names) {
		const end = output.indexOf(0x0a, start);
		// A found object's header is `<id> <type> <size>`; others end in a word.
		const [, type, size] = output.toString("utf8", start, end).split(" ");
		if (type !== "blob") {
			contents.push(undefined);
			start = end + 1;
			continue;
		}
		const length = Number(size);
		contents.push(output.subarray(end + 1, end + 1 + length));
		start = end + 1 + length + 1;
	}
	return contents;
}

/**
 * The paths under `root` that differ between the merge-base of `ref` and
 * `HEAD`, and the working tree.
 */
export function changedSince(root: string, ref: string): Set<string> {
	const base = git(root, ["merge-base", ref, "HEAD"]).toString("utf8").trim();
	const output = git(root, [
		"diff",
		"--name-only",
		"-z",
		"--no-renames",
		"--relative",
		base,
	]);
	return new Set(splitRecords(output).map((record) => decodePath(record).path));
}

/** Whether the working tree copy of `path` differs from its index entry. */
export function hasUnstagedChanges(root: string, path: string) {
	const output = git(root, [
		"--literal-pathspecs",
		"status",
		"--porcelain=v1",
		"-z",
		"--no-renames",
		"--untracked-files=all",
		"--",
		path,
	]);
	// Each record starts with the index and working tree status letters.
	return splitRecords(output).some((record) => record[1] !== 0x20);
}

export function stage(root: string, path: string) {
	git(root, ["--literal-pathspecs", "add", "--", path]);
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

function git(root: string, args: string[], input?: string) {
	try {
		return execFileSync("git", args, {
			cwd: root,
			encoding: "buffer",
			input: input === undefined ? undefined : Buffer.from(input),
			maxBuffer: Number.POSITIVE_INFINITY,
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
	} catch (error) {
		throw new LimitFileSizeError(
			`git ${args.find((arg) => !arg.startsWith("-"))} failed in ${root}: ${describeFailure(error)}`,
		);
	}
}

function describeFailure(error: unknown) {
	if (!(error instanceof Error)) return String(error);
	const stderr = "stderr" in error ? String(error.stderr).trim() : "";
	return stderr || error.message;
}
