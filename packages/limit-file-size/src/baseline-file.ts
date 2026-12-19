import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { LimitFileSizeError } from "./error.ts";
import { type Metric, metrics } from "./measure.ts";
import type { BaselineFormat } from "./options.ts";
import { packageVersion } from "./version.ts";

/** The baseline file: header fields first, then one entry per path. */
export interface Baseline {
	/** The package version that last wrote the file. */
	readonly version: string;
	/** The metrics with a limit, in canonical order. */
	readonly metrics: readonly Metric[];
	readonly count: number;
	/** Each path's recorded size per metric, or null for no exception. */
	readonly baseline: Readonly<Record<string, readonly (number | null)[]>>;
}

export type Entry = Record<Metric, number | null>;
export type Entries = Map<string, Entry>;

export interface StoredBaseline {
	readonly exists: boolean;
	readonly entries: Entries;
	readonly version?: string;
	/** The file's columns, count and entries in a canonical form. */
	readonly content?: string;
	readonly warnings: string[];
}

const semanticVersion = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/;

/** A baseline that can't be read as one, as opposed to a newer one. */
class BaselineFormatError extends LimitFileSizeError {}

/**
 * Reads the baseline, or no entries when the file is missing. Throws a
 * `LimitFileSizeError` when it isn't a baseline this version can read. With
 * `replace`, a malformed file reads as no entries, since it will be replaced.
 */
export function readBaseline(
	filename: string,
	{
		replace = false,
		read = readText,
	}: {
		readonly replace?: boolean;
		/** Reads the file's text, or undefined when it is missing. */
		readonly read?: (filename: string) => string | undefined;
	} = {},
): StoredBaseline {
	const text = read(filename);
	if (text === undefined) {
		return { exists: false, entries: new Map(), warnings: [] };
	}
	try {
		return parseBaseline(filename, text);
	} catch (error) {
		if (!(replace && error instanceof BaselineFormatError)) throw error;
		return { exists: true, entries: new Map(), warnings: [] };
	}
}

function parseBaseline(filename: string, text: string): StoredBaseline {
	const invalid = (problem: string) =>
		new BaselineFormatError(`The baseline ${filename} ${problem}`);
	const file = parseJson(text);
	if (!isRecord(file)) throw invalid("must be a JSON object");
	const version = readVersion(file.version);
	if (version === undefined) throw invalid("needs a version such as 1.0.0");
	if (version.major > currentMajor()) {
		throw new LimitFileSizeError(
			`The baseline ${filename} was written by limit-file-size ${version.text}; upgrade limit-file-size to read it`,
		);
	}
	const { metrics: columns, baseline } = file;
	if (!isList(columns) || !columns.every((name) => typeof name === "string")) {
		throw invalid("needs metrics, a list of metric names");
	}
	if (!isRecord(baseline)) {
		throw invalid("needs baseline, an object of entries");
	}
	const entries = readEntries(baseline, columns, invalid);
	const warnings =
		file.count === entries.size
			? []
			: [
					`The baseline ${filename} count is ${JSON.stringify(file.count ?? null)} but it has ${describeCount(entries.size)}; the next write fixes it.`,
				];
	return {
		exists: true,
		entries,
		version: version.text,
		content: canonical(columns, file.count, Object.entries(baseline)),
		warnings,
	};
}

function readEntries(
	baseline: Record<string, unknown>,
	columns: readonly string[],
	invalid: (problem: string) => Error,
) {
	const entries: Entries = new Map();
	for (const [entryPath, values] of Object.entries(baseline)) {
		if (!isList(values) || !values.every(isRecordedValue)) {
			throw invalid(
				`entry ${JSON.stringify(entryPath)} must be a list of sizes or nulls`,
			);
		}
		entries.set(entryPath, readEntry(columns, values));
	}
	return entries;
}

function readText(filename: string) {
	try {
		return fs.readFileSync(filename, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw new LimitFileSizeError(
			`Cannot read the baseline ${filename}: ${errorCode(error) ?? String(error)}`,
		);
	}
}

/**
 * Writes the entries, stamped with the current version, unless the file
 * already holds the same columns, count and entries in any formatting. Throws
 * a `LimitFileSizeError`, leaving the file as it was, when a custom format's
 * output doesn't parse back to the baseline.
 */
export function saveBaseline(
	filename: string,
	stored: StoredBaseline,
	columns: readonly Metric[],
	entries: Entries,
	format: BaselineFormat = "pretty",
): boolean {
	if (isSaved(stored, columns, entries)) return false;
	const rows = [...entries]
		.sort(([left], [right]) => compareCodeUnits(left, right))
		.map(
			([entryPath, entry]) =>
				[entryPath, columns.map((metric) => entry[metric])] as const,
		);
	const text = serialize({ version: packageVersion, columns, rows }, format);
	fs.mkdirSync(path.dirname(filename), { recursive: true });
	fs.writeFileSync(filename, text);
	return true;
}

/** Whether the file already holds the same columns, count and entries. */
export function isSaved(
	stored: StoredBaseline,
	columns: readonly Metric[],
	entries: Entries,
) {
	const rows = [...entries].map(
		([entryPath, entry]) =>
			[entryPath, columns.map((metric) => entry[metric])] as const,
	);
	return stored.content === canonical(columns, entries.size, rows);
}

type Row = readonly [string, readonly (number | null)[]];

interface Contents {
	readonly version: string;
	readonly columns: readonly Metric[];
	/** The entries, sorted by path. */
	readonly rows: readonly Row[];
}

function serialize(contents: Contents, format: BaselineFormat) {
	if (format === "pretty") return formatPretty(contents);
	if (format === "compact") return `${formatCompact(contents)}\n`;
	const baseline: Baseline = {
		version: contents.version,
		metrics: contents.columns,
		count: contents.rows.length,
		baseline: Object.fromEntries(contents.rows),
	};
	const text = runFormatter(format, structuredClone(baseline));
	if (
		typeof text !== "string" ||
		!isDeepStrictEqual(parseJson(text), baseline)
	) {
		throw new LimitFileSizeError(
			"The baselineFormat function's output doesn't parse back to the baseline; the baseline was not written",
		);
	}
	return text;
}

function runFormatter(
	format: (baseline: Baseline) => string,
	baseline: Baseline,
) {
	try {
		return format(baseline);
	} catch (error) {
		throw new LimitFileSizeError(
			`The baselineFormat function threw ${error instanceof Error ? error.message : String(error)}; the baseline was not written`,
		);
	}
}

function canonical(
	columns: readonly unknown[],
	count: unknown,
	rows: readonly (readonly [string, unknown])[],
) {
	const sorted = [...rows].sort(([left], [right]) =>
		compareCodeUnits(left, right),
	);
	return JSON.stringify([columns, count ?? null, sorted]);
}

/**
 * Two-space indentation with one entry per line. Built by hand, like the
 * compact format, since an object would put index-like paths first.
 */
function formatPretty({ version, columns, rows }: Contents) {
	const lines = rows.map(
		([entryPath, values]) =>
			`    ${JSON.stringify(entryPath)}: ${list(values)}`,
	);
	return [
		"{",
		`  "version": ${JSON.stringify(version)},`,
		`  "metrics": ${list(columns)},`,
		`  "count": ${rows.length},`,
		lines.length === 0
			? '  "baseline": {}'
			: `  "baseline": {\n${lines.join(",\n")}\n  }`,
		"}",
		"",
	].join("\n");
}

function formatCompact({ version, columns, rows }: Contents) {
	const entries = rows.map(
		([entryPath, values]) =>
			`${JSON.stringify(entryPath)}:${JSON.stringify(values)}`,
	);
	return `{"version":${JSON.stringify(version)},"metrics":${JSON.stringify(columns)},"count":${rows.length},"baseline":{${entries.join(",")}}}`;
}

function list(values: readonly unknown[]) {
	return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

export function compareCodeUnits(left: string, right: string) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function readEntry(columns: readonly string[], values: readonly unknown[]) {
	const entry = emptyEntry();
	for (const metric of metrics) {
		const value = values[columns.indexOf(metric)];
		entry[metric] = typeof value === "number" ? value : null;
	}
	return entry;
}

export function emptyEntry(): Entry {
	return { characters: null, lines: null };
}

export function hasException(entry: Entry) {
	return metrics.some((metric) => entry[metric] !== null);
}

function readVersion(value: unknown) {
	const match = typeof value === "string" ? semanticVersion.exec(value) : null;
	return match ? { text: match[0], major: Number(match[1]) } : undefined;
}

function currentMajor() {
	return Number(packageVersion.split(".")[0]);
}

function isRecordedValue(value: unknown) {
	return value === null || (Number.isSafeInteger(value) && Number(value) >= 0);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isList(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function describeCount(count: number) {
	return `${count} ${count === 1 ? "entry" : "entries"}`;
}

function errorCode(error: unknown) {
	return error instanceof Error && "code" in error ? error.code : undefined;
}
