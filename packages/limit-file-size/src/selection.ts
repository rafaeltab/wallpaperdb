import path from "node:path";
import { listFiles } from "./git.ts";
import { compilePatterns } from "./glob.ts";
import { type Measurement, type Metric, measure, metrics } from "./measure.ts";
import {
	type Limits,
	type SelectionOptions,
	validateOptions,
} from "./options.ts";

export interface MeasuredFile {
	readonly path: string;
	readonly measurement: Measurement;
}

const limitOptions = {
	characters: "maxCharacters",
	lines: "maxLines",
} as const satisfies Record<Metric, keyof Limits>;

const defaultBaselineFile = ".limit-file-size/baseline.json";

/**
 * Validates the options and measures the selected files. The limits list
 * only the metrics with a limit, in canonical order.
 */
export function measureFiles(options: SelectionOptions) {
	validateOptions(options);
	const root = path.resolve(options.root ?? ".");
	const selected = compilePatterns(options.files ?? ["**"]);
	const limits = metrics.flatMap((metric) => {
		const limit = options[limitOptions[metric]];
		return limit === undefined ? [] : [{ metric, limit }];
	});
	const baselineFile = path.resolve(
		root,
		options.baselineFile ?? defaultBaselineFile,
	);
	// The baseline grows with every oversized file, so it is never measured.
	const baselinePath = path
		.relative(root, baselineFile)
		.split(path.sep)
		.join("/");
	const files: MeasuredFile[] = [];
	for (const file of listFiles(root).filter(selected)) {
		if (file === baselinePath) continue;
		const measurement = measure(path.join(root, file));
		if (measurement !== undefined) files.push({ path: file, measurement });
	}
	return {
		files,
		limits,
		baselineFile: path.resolve(
			root,
			options.baselineFile ?? defaultBaselineFile,
		),
	};
}
