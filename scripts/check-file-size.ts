import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const characterLimit = 20_000;
const baselinePath = "scripts/file-size-baseline.json";
const shrinkCommand = "make run PACKAGE=root SCRIPT=file-size:shrink-baseline";

type Baseline = Record<string, number>;
type Sizes = Map<string, number>;

const authored = /\.(?:[cm]?[jt]sx?|mdx?|css|sh|py)$/;
const excluded =
	/^packages\/istanbul-lib-coverage\/|(?:^|\/)(?:node_modules|dist|build|coverage|vendor|third_party|generated|__generated__|__snapshots__|drizzle|migrations)\/|\.(?:gen|generated)\.[^/]+$|\.d\.[cm]?ts$/;

function isChecked(path: string): boolean {
	return authored.test(path) && !excluded.test(path);
}

function measure(root: string): Sizes {
	const listing = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		{ cwd: root, encoding: "utf8" },
	);
	const paths = [...new Set(listing.split("\0"))]
		.filter(isChecked)
		.filter((path) => existsSync(join(root, path)));
	return new Map(
		paths.map((path) => [
			path,
			[...readFileSync(join(root, path), "utf8")].length,
		]),
	);
}

function currentSize(sizes: Sizes, path: string): number {
	return sizes.get(path) ?? 0;
}

function allowance(recorded: number | undefined): number {
	return recorded ?? characterLimit;
}

function oversized(path: string, size: number, recorded?: number): string {
	return recorded === undefined
		? `${path}: ${size} characters exceeds the ${characterLimit}-character limit. Split it into files under the limit.`
		: `${path}: ${size} characters exceeds its baseline of ${recorded} characters. Shrink it to at most ${recorded} characters; baseline entries never grow.`;
}

function sizeError(path: string, size: number, recorded?: number): string[] {
	return size > allowance(recorded) ? [oversized(path, size, recorded)] : [];
}

function sizeErrors(sizes: Sizes, baseline: Baseline): string[] {
	const stale = Object.keys(baseline).filter(
		(path) => currentSize(sizes, path) <= characterLimit,
	);
	return [
		...[...sizes].flatMap(([path, size]) =>
			sizeError(path, size, baseline[path]),
		),
		...stale.map(
			(path) =>
				`${path}: stale ${baselinePath} entry; the file is now within the ${characterLimit}-character limit, excluded, or gone. Run \`${shrinkCommand}\`.`,
		),
	];
}

function shrinkBaseline(sizes: Sizes, baseline: Baseline): Baseline {
	return Object.fromEntries(
		Object.entries(baseline)
			.filter(([path]) => currentSize(sizes, path) > characterLimit)
			.map(([path, recorded]) => [
				path,
				Math.min(currentSize(sizes, path), recorded),
			]),
	);
}

function run(root: string, shrink: boolean): string[] {
	const baselineFile = join(root, baselinePath);
	const baseline: Baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
	const sizes = measure(root);
	if (!shrink) return sizeErrors(sizes, baseline);
	const shrunk = shrinkBaseline(sizes, baseline);
	writeFileSync(baselineFile, `${JSON.stringify(shrunk, null, "\t")}\n`);
	return [];
}

if (import.meta.main) {
	const root = resolve(import.meta.dirname, "..");
	const errors = run(root, process.argv.includes("--shrink-baseline"));
	if (errors.length > 0) {
		console.error(errors.join("\n"));
		process.exitCode = 1;
	}
}
