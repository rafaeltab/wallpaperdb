import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { createCoverageMap, publishReports } from "./publish-reports.mjs";
import { workspacesWithScript } from "./inventory.mjs";
import { reconcileFunctionRanges } from "./reconcile-functions.mjs";
import { reportInput } from "./report-input.mjs";
import { workspaceArguments } from "./workspace.mjs";

const {
	root,
	args: [output, ...args],
} = workspaceArguments(process.argv.slice(2));
assert(
	output && args.length,
	"Usage: wallpaperdb-coverage <output directory> (--workspaces | <reports...>)",
);

let inputs = args;
if (args.length === 1 && args[0] === "--workspaces") {
	const workspaces = await workspacesWithScript(root, "coverage");
	inputs = workspaces.map(({ directory }) =>
		resolve(root, directory, "coverage/workspace/coverage-final.json"),
	);
}
assert(inputs.length, "No coverage reports selected");

const merged = createCoverageMap();
for (const input of inputs) {
	const data: unknown = JSON.parse(await readFile(input, "utf8"));
	const report = reportInput(data, root);
	const previous = merged.toJSON();
	for (const [path, file] of Object.entries(report)) {
		if (previous[path]) await reconcileFunctionRanges(previous[path], file);
	}
	merged.merge(report);
}

const portable = Object.fromEntries(
	merged.files().map((absolute) => {
		const path = relative(root, absolute).split(sep).join("/");
		return [path, { ...merged.fileCoverageFor(absolute).toJSON(), path }];
	}),
);
await publishReports(merged, resolve(output), portable);
