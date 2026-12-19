import fs from "node:fs";
import path from "node:path";
import { LimitFileSizeError } from "./error.ts";
import { type ListedFile, listFiles } from "./git.ts";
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
	const patterns = options.files ?? ["**"];
	const selected = compilePatterns(patterns);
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
	const listed = listFiles(root, options.includeIgnored).filter(
		(file) => file.path !== baselinePath && selected(file.path),
	);
	const warnings: string[] = [];
	if (listed.length === 0) {
		warnings.push(`No files match the patterns ${JSON.stringify(patterns)}`);
	}
	const files: MeasuredFile[] = [];
	for (const file of validPaths(
		root,
		listed,
		warnings,
		options.ignoreInvalidPaths,
	)) {
		const measurement = measure(path.join(root, file));
		if (measurement !== undefined) files.push({ path: file, measurement });
	}
	return {
		files,
		limits,
		warnings,
		baselineFile: path.resolve(
			root,
			options.baselineFile ?? defaultBaselineFile,
		),
	};
}

/**
 * Throws for a regular file whose path isn't valid UTF-8, or skips it with a
 * warning. Other entries with such paths, like symlinks, are always skipped.
 */
function validPaths(
	root: string,
	files: ListedFile[],
	warnings: string[],
	ignoreInvalidPaths = false,
) {
	return files.flatMap((file) => {
		if (file.invalid === undefined) return [file.path];
		if (!isRegularFile(root, file.bytes)) return [];
		if (!ignoreInvalidPaths) {
			throw new LimitFileSizeError(`${file.invalid} is not a valid UTF-8 path`);
		}
		warnings.push(`Skipped ${file.invalid}, which is not a valid UTF-8 path`);
		return [];
	});
}

function isRegularFile(root: string, relative: Buffer = Buffer.alloc(0)) {
	const filename = Buffer.concat([Buffer.from(root + path.sep), relative]);
	return fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile() === true;
}
