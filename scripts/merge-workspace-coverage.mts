import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { coverageMap, publishReports, reportInput } from "@wallpaperdb/coverage-runtime";

const root = fileURLToPath(new URL("../", import.meta.url));
const [output, ...inputs] = process.argv.slice(2);
assert(output && inputs.length, "Usage: merge-workspace-coverage <output directory> <reports...>");

const merged = coverageMap({});
for (const input of inputs) {
	const data: unknown = JSON.parse(await readFile(input, "utf8"));
	merged.merge(coverageMap(reportInput(data, root, ".")));
}

const portable = Object.fromEntries(
	merged.files().map((absolute) => {
		const path = relative(root, absolute).split(sep).join("/");
		return [path, { ...merged.fileCoverageFor(absolute).toJSON(), path }];
	}),
);
await publishReports(merged.toJSON(), resolve(output), portable);
