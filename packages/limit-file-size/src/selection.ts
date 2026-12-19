import fs from "node:fs";
import path from "node:path";
import { LimitFileSizeError } from "./error.ts";
import {
	changedSince,
	type ListedFile,
	listFiles,
	listStaged,
	readBlobs,
} from "./git.ts";
import { compilePatterns } from "./glob.ts";
import {
	Counter,
	type Measurement,
	type Metric,
	measure,
	metrics,
} from "./measure.ts";
import {
	type Limits,
	type Scope,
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
 * Validates the options and measures the selected files in the scope. The
 * limits list only the metrics with a limit, in canonical order. `inScope`
 * tells whether a path is in the scope, selected or not.
 */
export function measureFiles(
	options: SelectionOptions & { readonly scope?: Scope },
) {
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
	const baselinePath = path
		.relative(root, baselineFile)
		.split(path.sep)
		.join("/");
	// The baseline grows with every oversized file, so it is never measured.
	const measured = (file: string) => file !== baselinePath && selected(file);
	const warnings: string[] = [];
	const scope = options.scope ?? "all";
	const { files, inScope } =
		scope === "staged"
			? measureStaged(root, measured, warnings, options.ignoreInvalidPaths)
			: measureWorkingTree(root, measured, scope, warnings, {
					...options,
					files: patterns,
				});
	return { root, files, limits, warnings, baselineFile, baselinePath, inScope };
}

/** Measures the listed files, or in the since scope the changed ones. */
function measureWorkingTree(
	root: string,
	measured: (file: string) => boolean,
	scope: "all" | { readonly since: string },
	warnings: string[],
	options: SelectionOptions,
) {
	// Ignored files are only included in the full scope.
	const listed = listFiles(root, scope === "all" && options.includeIgnored);
	let inScope = (_file: string) => true;
	if (scope !== "all") {
		const changed = changedSince(root, scope.since);
		// Untracked files are new since any ref.
		for (const file of listed) if (file.untracked) changed.add(file.path);
		inScope = (file) => changed.has(file);
	}
	const selected = listed.filter(
		(file) => inScope(file.path) && measured(file.path),
	);
	if (scope === "all" && selected.length === 0) {
		warnings.push(
			`No files match the patterns ${JSON.stringify(options.files)}`,
		);
	}
	const files: MeasuredFile[] = [];
	for (const file of validPaths(
		selected,
		(entry) => isRegularFile(root, entry.bytes),
		warnings,
		options.ignoreInvalidPaths,
	)) {
		const measurement = measure(path.join(root, file.path));
		if (measurement !== undefined) {
			files.push({ path: file.path, measurement });
		}
	}
	return { files, inScope };
}

function measureStaged(
	root: string,
	measured: (file: string) => boolean,
	warnings: string[],
	ignoreInvalidPaths?: boolean,
) {
	const staged = listStaged(root);
	const blobs = validPaths(
		staged.filter(
			(change) => change.blob !== undefined && measured(change.path),
		),
		() => true,
		warnings,
		ignoreInvalidPaths,
	);
	const counters = blobs.map(() => new Counter());
	readBlobs(
		root,
		blobs.map(({ blob }) => blob ?? ""),
		(index, chunk) => counters[index].add(chunk, chunk.length),
	);
	const files = blobs.map(({ path: file }, index) => ({
		path: file,
		measurement: counters[index].measurement(),
	}));
	const paths = new Set(staged.map((change) => change.path));
	return { files, inScope: (file: string) => paths.has(file) };
}

/**
 * Throws for a regular file whose path isn't valid UTF-8, or skips it with a
 * warning. Other entries with such paths, like symlinks, are always skipped.
 */
function validPaths<File extends ListedFile>(
	files: File[],
	isRegular: (file: File) => boolean,
	warnings: string[],
	ignoreInvalidPaths = false,
) {
	return files.filter((file) => {
		if (file.invalid === undefined) return true;
		if (!isRegular(file)) return false;
		if (!ignoreInvalidPaths) {
			throw new LimitFileSizeError(`${file.invalid} is not a valid UTF-8 path`);
		}
		warnings.push(`Skipped ${file.invalid}, which is not a valid UTF-8 path`);
		return false;
	});
}

function isRegularFile(root: string, relative: Buffer = Buffer.alloc(0)) {
	const filename = Buffer.concat([Buffer.from(root + path.sep), relative]);
	return fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile() === true;
}
