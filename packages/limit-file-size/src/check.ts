import {
	compareCodeUnits,
	type Entries,
	type Entry,
	emptyEntry,
	hasException,
	readBaseline,
	saveBaseline,
} from "./baseline-file.ts";
import { type Metric, metrics } from "./measure.ts";
import type { SelectionOptions } from "./options.ts";
import { type MeasuredFile, measureFiles } from "./selection.ts";

export interface CheckOptions extends SelectionOptions {
	/** Applies the tightenable baseline changes. */
	readonly write?: boolean;
}

export type Violation = {
	readonly path: string;
	readonly metric: Metric;
	readonly size: number;
	readonly limit: number;
} & (
	| { readonly reason: "limit" }
	| { readonly reason: "baseline"; readonly recorded: number }
);

export interface BaselineChange {
	readonly path: string;
	readonly metric: Metric;
	readonly from: number | null;
	readonly to: number | null;
}

export interface CheckResult {
	readonly ok: boolean;
	/** The number of files measured. */
	readonly checked: number;
	readonly violations: Violation[];
	/** The baseline changes `write` applies, or applied. */
	readonly tightenable: BaselineChange[];
	readonly written: boolean;
	/** Problems that don't fail the check, such as patterns matching no file. */
	readonly warnings: string[];
}

/**
 * Measures the files Git lists under the root that the patterns select, and
 * reports each one over its allowance: the larger of the limit and its
 * baseline entry. Throws a `LimitFileSizeError` for invalid options, a Git
 * failure or an unreadable baseline, never for violations.
 */
export function check(options: CheckOptions = {}): CheckResult {
	const { files, limits, baselineFile, warnings } = measureFiles(options);
	const stored = readBaseline(baselineFile);
	const violations: Violation[] = [];
	const next: Entries = new Map();
	for (const file of files) {
		const recorded = stored.entries.get(file.path) ?? emptyEntry();
		const entry = ratchet(file, recorded, limits, violations);
		if (hasException(entry)) next.set(file.path, entry);
	}
	const written =
		options.write === true &&
		stored.exists &&
		saveBaseline(
			baselineFile,
			stored,
			limits.map(({ metric }) => metric),
			next,
		);
	return {
		ok: violations.length === 0,
		checked: files.length,
		// A stable sort keeps each path's metrics in canonical order.
		violations: violations.sort(byPath),
		tightenable: changes(stored.entries, next),
		written,
		warnings: [...warnings, ...stored.warnings],
	};
}

/**
 * Adds the file's violations and returns its tightened entry: each recorded
 * value lowered to the current size while that is over the limit, else null.
 */
function ratchet(
	file: MeasuredFile,
	recorded: Entry,
	limits: readonly { metric: Metric; limit: number }[],
	violations: Violation[],
) {
	const entry = emptyEntry();
	for (const { metric, limit } of limits) {
		const size = file.measurement[metric];
		const value = recorded[metric];
		const exception = value !== null && value > limit ? value : undefined;
		if (size > (exception ?? limit)) {
			violations.push(violation(file, metric, limit, exception));
		}
		if (exception !== undefined && size > limit) {
			entry[metric] = Math.min(size, exception);
		}
	}
	return entry;
}

function violation(
	file: MeasuredFile,
	metric: Metric,
	limit: number,
	recorded: number | undefined,
): Violation {
	const size = file.measurement[metric];
	const found = { path: file.path, metric, size, limit };
	return recorded === undefined
		? { ...found, reason: "limit" }
		: { ...found, reason: "baseline", recorded };
}

/** The value changes from one set of entries to the next, sorted by path. */
export function changes(from: Entries, to: Entries): BaselineChange[] {
	const paths = new Set([...from.keys(), ...to.keys()]);
	return [...paths].sort(compareCodeUnits).flatMap((path) => {
		const before = from.get(path) ?? emptyEntry();
		const after = to.get(path) ?? emptyEntry();
		return metrics
			.filter((metric) => before[metric] !== after[metric])
			.map((metric) => ({
				path,
				metric,
				from: before[metric],
				to: after[metric],
			}));
	});
}

function byPath(left: { path: string }, right: { path: string }) {
	return compareCodeUnits(left.path, right.path);
}
