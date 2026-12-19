import path from "node:path";
import { compilePatterns } from "./glob.ts";
import { listFiles } from "./git.ts";
import { type Metric, measure, metrics } from "./measure.ts";
import { type Limits, validateOptions } from "./options.ts";

export interface CheckOptions extends Limits {
	/** The directory paths are relative to. Defaults to the working directory. */
	readonly root?: string;
	/** Ordered patterns; the last match decides and `!` excludes. Defaults to `["**"]`. */
	readonly files?: readonly string[];
}

export interface Violation {
	readonly path: string;
	readonly metric: Metric;
	readonly size: number;
	readonly limit: number;
	readonly reason: "limit";
}

export interface BaselineChange {
	readonly path: string;
	readonly metric: Metric;
	readonly from: number;
	readonly to: number | null;
}

export interface CheckResult {
	readonly ok: boolean;
	/** The number of files measured. */
	readonly checked: number;
	readonly violations: Violation[];
	readonly tightenable: BaselineChange[];
	readonly written: boolean;
}

const limitOptions = {
	characters: "maxCharacters",
	lines: "maxLines",
} as const satisfies Record<Metric, keyof Limits>;

/**
 * Measures the files Git lists under the root that the patterns select, and
 * reports each one over a limit. Throws a `LimitFileSizeError` for invalid
 * options or a Git failure, never for violations.
 */
export function check(options: CheckOptions = {}): CheckResult {
	validateOptions(options);
	const root = path.resolve(options.root ?? ".");
	const selected = compilePatterns(options.files ?? ["**"]);
	const limits = metrics.flatMap((metric) => {
		const limit = options[limitOptions[metric]];
		return limit === undefined ? [] : [{ metric, limit }];
	});
	const violations: Violation[] = [];
	let checked = 0;
	for (const file of listFiles(root).filter(selected)) {
		const measurement = measure(path.join(root, file));
		if (measurement === undefined) continue;
		checked++;
		for (const { metric, limit } of limits) {
			const size = measurement[metric];
			if (size > limit) {
				violations.push({ path: file, metric, size, limit, reason: "limit" });
			}
		}
	}
	return {
		ok: violations.length === 0,
		checked,
		// A stable sort keeps each path's metrics in canonical order.
		violations: violations.sort((left, right) =>
			compareCodeUnits(left.path, right.path),
		),
		tightenable: [],
		written: false,
	};
}

function compareCodeUnits(left: string, right: string) {
	return left < right ? -1 : left > right ? 1 : 0;
}
