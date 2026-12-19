import { LimitFileSizeError } from "./error.ts";

export interface Limits {
	/** The most characters (Unicode code points) a file may have. */
	readonly maxCharacters?: number;
	/** The most lines a file may have. */
	readonly maxLines?: number;
}

/** The options `check` and `baseline` share. */
export interface SelectionOptions extends Limits {
	/** The directory paths are relative to. Defaults to the working directory. */
	readonly root?: string;
	/** Ordered patterns; the last match decides and `!` excludes. Defaults to `["**"]`. */
	readonly files?: readonly string[];
	/** The baseline, relative to the root. Defaults to `.limit-file-size/baseline.json`. */
	readonly baselineFile?: string;
	/** Also lists files Git ignores. */
	readonly includeIgnored?: boolean;
	/** Skips paths that aren't valid UTF-8 with a warning instead of failing. */
	readonly ignoreInvalidPaths?: boolean;
}

/**
 * The files a check covers: every selected file, the staged contents of the
 * staged files, or the files changed from the merge-base of a ref with
 * `HEAD` to the working tree.
 */
export type Scope = "all" | "staged" | { readonly since: string };

interface UncheckedOptions extends Limits {
	readonly scope?: unknown;
	readonly root?: unknown;
	readonly files?: unknown;
	readonly baselineFile?: unknown;
	readonly write?: unknown;
	readonly force?: unknown;
	readonly includeIgnored?: unknown;
	readonly ignoreInvalidPaths?: unknown;
}

/** Throws a `LimitFileSizeError` naming the first invalid option. */
export function validateOptions(options: UncheckedOptions) {
	validateLimits(options);
	validateFiles(options.files);
	validateScope(options.scope);
	for (const name of ["root", "baselineFile"] as const) {
		const value = options[name];
		if (value !== undefined && (typeof value !== "string" || value === "")) {
			fail(`${name} must be a path string`);
		}
	}
	for (const name of [
		"write",
		"force",
		"includeIgnored",
		"ignoreInvalidPaths",
	] as const) {
		const value = options[name];
		if (value !== undefined && typeof value !== "boolean") {
			fail(`${name} must be true or false`);
		}
	}
}

function validateLimits(options: Limits) {
	for (const name of ["maxCharacters", "maxLines"] as const) {
		const limit: unknown = options[name];
		if (
			limit !== undefined &&
			!(Number.isSafeInteger(limit) && Number(limit) >= 0)
		) {
			fail(
				`${name} must be a non-negative integer, got ${JSON.stringify(limit)}`,
			);
		}
	}
	if (options.maxCharacters === undefined && options.maxLines === undefined) {
		fail("Set maxCharacters, maxLines or both");
	}
}

function validateFiles(files: unknown) {
	if (
		files !== undefined &&
		!(Array.isArray(files) && files.every((file) => typeof file === "string"))
	) {
		fail("files must be an array of pattern strings");
	}
}

function validateScope(scope: unknown) {
	if (scope === undefined || scope === "all" || scope === "staged") return;
	const since =
		typeof scope === "object" && scope !== null && "since" in scope
			? scope.since
			: undefined;
	if (typeof since !== "string") {
		fail('scope must be "all", "staged" or { since: ref }');
	}
	if (since === "" || since.startsWith("-")) {
		fail(`scope.since must be a Git ref, got ${JSON.stringify(since)}`);
	}
}

function fail(message: string): never {
	throw new LimitFileSizeError(message);
}
