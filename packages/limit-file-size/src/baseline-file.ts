import fs from "node:fs";
import path from "node:path";
import { LimitFileSizeError } from "./error.ts";
import { type Metric, metrics } from "./measure.ts";

/** The baseline file: header fields first, then one entry per path. */
export interface Baseline {
	/** The package version that last wrote the file. */
	readonly version: string;
	/** The column names, in canonical order. */
	readonly metrics: readonly Metric[];
	/** The number of entries. */
	readonly count: number;
	/** Each path's recorded size per column, or null for no exception. */
	readonly baseline: Readonly<Record<string, readonly (number | null)[]>>;
}

/** One recorded value, or null, per metric. */
export type Entry = Record<Metric, number | null>;
export type Entries = Map<string, Entry>;

export interface StoredBaseline {
	readonly entries: Entries;
	/** The file's text, or undefined when there is no file. */
	readonly text?: string;
	readonly version?: string;
	readonly warnings: string[];
}

export const packageVersion: string = JSON.parse(
	fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

const semanticVersion = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/;

/**
 * Reads the baseline, or no entries when the file is missing. Throws a
 * `LimitFileSizeError` when it isn't a baseline this version can read.
 */
export function readBaseline(filename: string): StoredBaseline {
	const text = readText(filename);
	if (text === undefined) return { entries: new Map(), warnings: [] };
	const invalid = (problem: string) =>
		new LimitFileSizeError(`The baseline ${filename} ${problem}`);
	const file = parseJson(text);
	if (!isRecord(file)) throw invalid("must be a JSON object");
	const version = readVersion(file.version);
	if (version === undefined) throw invalid("needs a version such as 1.0.0");
	if (version.major > currentMajor()) {
		throw invalid(
			`was written by limit-file-size ${version.text}; upgrade limit-file-size to read it`,
		);
	}
	const { metrics: columns, baseline } = file;
	if (!isList(columns) || !columns.every((name) => typeof name === "string")) {
		throw invalid("needs metrics, a list of metric names");
	}
	if (!isRecord(baseline))
		throw invalid("needs baseline, an object of entries");
	const entries: Entries = new Map();
	for (const [entryPath, values] of Object.entries(baseline)) {
		if (!isList(values) || !values.every(isRecordedValue)) {
			throw invalid(
				`entry ${JSON.stringify(entryPath)} must be a list of sizes or nulls`,
			);
		}
		entries.set(entryPath, readEntry(columns, values));
	}
	const warnings =
		file.count === entries.size
			? []
			: [
					`The baseline ${filename} count is ${JSON.stringify(file.count)} but it has ${describeCount(entries.size)}; the next write fixes it.`,
				];
	return { entries, text, version: version.text, warnings };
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
 * Writes the entries when the file's content would change, stamping the
 * current version. Otherwise leaves the file, and its version, alone.
 */
export function saveBaseline(
	filename: string,
	stored: StoredBaseline,
	columns: readonly Metric[],
	entries: Entries,
): boolean {
	const unchanged =
		stored.text !== undefined &&
		formatPretty(stored.version ?? packageVersion, columns, entries) ===
			stored.text;
	if (unchanged) return false;
	fs.mkdirSync(path.dirname(filename), { recursive: true });
	fs.writeFileSync(filename, formatPretty(packageVersion, columns, entries));
	return true;
}

/**
 * Two-space indentation with one entry per line, sorted by path in code-unit
 * order. Built by hand, since an object would put index-like paths first.
 */
function formatPretty(
	version: string,
	columns: readonly Metric[],
	entries: Entries,
) {
	const list = (values: readonly unknown[]) =>
		`[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
	const lines = [...entries]
		.sort(([left], [right]) => compareCodeUnits(left, right))
		.map(
			([entryPath, entry]) =>
				`    ${JSON.stringify(entryPath)}: ${list(columns.map((metric) => entry[metric]))}`,
		);
	return [
		"{",
		`  "version": ${JSON.stringify(version)},`,
		`  "metrics": ${list(columns)},`,
		`  "count": ${entries.size},`,
		lines.length === 0
			? '  "baseline": {}'
			: `  "baseline": {\n${lines.join(",\n")}\n  }`,
		"}",
		"",
	].join("\n");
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
