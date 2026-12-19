import {
	type Entries,
	emptyEntry,
	readBaseline,
	saveBaseline,
} from "./baseline-file.ts";
import { type BaselineChange, changes } from "./check.ts";
import { LimitFileSizeError } from "./error.ts";
import type { SelectionOptions } from "./options.ts";
import { measureFiles } from "./selection.ts";

export interface BaselineOptions extends SelectionOptions {
	/** Rewrites an existing baseline from scratch. */
	readonly force?: boolean;
}

export interface BaselineResult {
	/** The values that differ from the previous baseline, if any. */
	readonly changes: BaselineChange[];
	/** Whether the baseline file was written. */
	readonly written: boolean;
}

/**
 * Records every selected file over a limit in a new baseline. Throws a
 * `LimitFileSizeError` when a baseline exists, unless `force` is set.
 */
export function baseline(options: BaselineOptions = {}): BaselineResult {
	const { files, limits, baselineFile } = measureFiles(options);
	const stored = readBaseline(baselineFile);
	if (stored.text !== undefined && options.force !== true) {
		throw new LimitFileSizeError(
			`The baseline ${baselineFile} already exists; use --force to rewrite it`,
		);
	}
	const next: Entries = new Map();
	for (const file of files) {
		const entry = emptyEntry();
		for (const { metric, limit } of limits) {
			const size = file.measurement[metric];
			if (size > limit) entry[metric] = size;
		}
		if (limits.some(({ metric }) => entry[metric] !== null)) {
			next.set(file.path, entry);
		}
	}
	const columns = limits.map(({ metric }) => metric);
	return {
		changes: changes(stored.entries, next),
		written: saveBaseline(baselineFile, stored, columns, next),
	};
}
