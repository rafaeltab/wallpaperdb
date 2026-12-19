import {
	type Entries,
	emptyEntry,
	hasException,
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
	readonly changes: BaselineChange[];
	readonly written: boolean;
	/** Problems that don't fail the baseline, such as patterns matching no file. */
	readonly warnings: string[];
}

/**
 * Records every selected file over a limit in a new baseline. Throws a
 * `LimitFileSizeError` when a baseline exists, unless `force` is set.
 */
export function baseline(options: BaselineOptions = {}): BaselineResult {
	const { files, limits, baselineFile, warnings } = measureFiles(options);
	const force = options.force === true;
	const stored = readBaseline(baselineFile, { replace: force });
	if (stored.exists && !force) {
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
		if (hasException(entry)) next.set(file.path, entry);
	}
	const columns = limits.map(({ metric }) => metric);
	return {
		changes: changes(stored.entries, next),
		written: saveBaseline(baselineFile, stored, columns, next),
		warnings,
	};
}
