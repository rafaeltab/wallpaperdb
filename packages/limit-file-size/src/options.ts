import type { Baseline } from "./baseline-file.ts";
import { LimitFileSizeError } from "./error.ts";

export interface Limits {
	/** The most characters (Unicode code points) a file may have. */
	readonly maxCharacters?: number;
	/** The most lines a file may have. */
	readonly maxLines?: number;
}

/** Limits for the files its patterns select, over the top-level limits. */
export interface Rule extends Limits {
	/** Ordered patterns; the last match decides and `!` excludes. */
	readonly files: readonly string[];
}

/**
 * How the baseline is written: `pretty` (one entry per line), `compact` (a
 * single line) or a function whose output must parse back to the baseline.
 */
export type BaselineFormat =
	| "pretty"
	| "compact"
	| ((baseline: Baseline) => string);

/** The settings a config file holds; all plain JSON data but the formatter. */
export interface Config extends Limits {
	/** The directory paths are relative to. Defaults to the config's directory. */
	readonly root?: string;
	/** Ordered patterns; the last match decides and `!` excludes. Defaults to `["**"]`. */
	readonly files?: readonly string[];
	/** Later rules win: the last one selecting a file sets its limits. */
	readonly rules?: readonly Rule[];
	/** The baseline, relative to the root. Defaults to `.limit-file-size/baseline.json`. */
	readonly baselineFile?: string;
	/** Defaults to `pretty`. */
	readonly baselineFormat?: BaselineFormat;
	/** Also lists files Git ignores. */
	readonly includeIgnored?: boolean;
	/** Skips paths that aren't valid UTF-8 with a warning instead of failing. */
	readonly ignoreInvalidPaths?: boolean;
}

/** The options `check` and `baseline` share. */
export interface SelectionOptions extends Config {
	/** The directory paths are relative to. Defaults to the working directory. */
	readonly root?: string;
}

/**
 * The files a check covers: every selected file, the staged contents of the
 * staged files, or the files changed from the merge-base of a ref with
 * `HEAD` to the working tree.
 */
export type Scope = "all" | "staged" | { readonly since: string };

type Unchecked = {
	readonly [Name in keyof Config | "scope" | "write" | "force"]?: unknown;
};

const switches = [
	"write",
	"force",
	"includeIgnored",
	"ignoreInvalidPaths",
] as const;

/** Throws a `LimitFileSizeError` naming the first invalid option. */
export function validateOptions(options: Unchecked) {
	validateScope(options.scope);
	for (const name of ["write", "force"] as const) validateSwitch(options, name);
	validateConfig(options);
	if (![options, ...(options.rules ?? [])].some(hasLimit)) {
		fail("Set maxCharacters, maxLines or both");
	}
}

/**
 * Throws a `LimitFileSizeError` naming the first setting of the wrong type.
 * A config may set no limit, since flags can add one.
 */
export function validateConfig(config: Unchecked): asserts config is Config {
	validateLimits(config);
	validateFiles("files", config.files);
	validateRules(config.rules);
	for (const name of ["root", "baselineFile"] as const) {
		const value = config[name];
		if (value !== undefined && (typeof value !== "string" || value === "")) {
			fail(`${name} must be a path string`);
		}
	}
	validateBaselineFormat(config.baselineFormat);
	for (const name of switches) validateSwitch(config, name);
}

function validateSwitch(options: Unchecked, name: (typeof switches)[number]) {
	const value = options[name];
	if (value !== undefined && typeof value !== "boolean") {
		fail(`${name} must be true or false`);
	}
}

function validateRules(rules: unknown) {
	if (rules === undefined) return;
	if (!Array.isArray(rules)) fail("rules must be an array of rules");
	rules.forEach((rule: unknown, index) => {
		if (!isRecord(rule)) fail(`rules[${index}] must be an object`);
		if (rule.files === undefined) fail(`rules[${index}] needs files`);
		validateFiles(`rules[${index}].files`, rule.files);
		validateLimits(rule, `rules[${index}].`);
	});
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateLimits(options: Unchecked, prefix = "") {
	for (const name of ["maxCharacters", "maxLines"] as const) {
		const limit = options[name];
		if (
			limit !== undefined &&
			!(Number.isSafeInteger(limit) && Number(limit) >= 0)
		) {
			fail(
				`${prefix}${name} must be a non-negative integer, got ${JSON.stringify(limit)}`,
			);
		}
	}
}

function hasLimit(limits: Limits) {
	return limits.maxCharacters !== undefined || limits.maxLines !== undefined;
}

function validateFiles(name: string, files: unknown) {
	if (
		files !== undefined &&
		!(Array.isArray(files) && files.every((file) => typeof file === "string"))
	) {
		fail(`${name} must be an array of pattern strings`);
	}
}

function validateBaselineFormat(format: unknown) {
	if (
		format !== undefined &&
		format !== "pretty" &&
		format !== "compact" &&
		typeof format !== "function"
	) {
		fail(
			`baselineFormat must be pretty, compact or a function, got ${JSON.stringify(format)}`,
		);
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
