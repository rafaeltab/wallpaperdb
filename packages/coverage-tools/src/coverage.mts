import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { coverageMap, publishReports } from "./publish-reports.mjs";
import { coverageWorkspaces } from "./inventory.mjs";
import { reportInput } from "./report-input.mjs";
import { workspaceArguments } from "./workspace.mjs";

const {
	root,
	args: [output, ...args],
} = workspaceArguments(process.argv.slice(2));
assert(
	output && args.length,
	"Usage: wallpaperdb-coverage <output directory> <reports...>",
);

const mode = args[0];
let inputs = args;
if (mode === "--repository" || mode === "--factory") {
	const workspaces = await coverageWorkspaces(root);
	inputs = workspaces
		.filter(
			({ directory, reports }) =>
				reports.length &&
				(directory === "apps/factory") === (mode === "--factory"),
		)
		.map(({ directory }) =>
			resolve(root, directory, "coverage/workspace/coverage-final.json"),
		);
}
assert(inputs.length, "No coverage reports selected");

const merged = coverageMap({});
for (const input of inputs) {
	const data: unknown = JSON.parse(await readFile(input, "utf8"));
	merged.merge(coverageMap(reportInput(data, root)));
}

const portable = Object.fromEntries(
	merged.files().map((absolute) => {
		const path = relative(root, absolute).split(sep).join("/");
		return [path, { ...merged.fileCoverageFor(absolute).toJSON(), path }];
	}),
);
if (mode === "--repository" || mode === "--factory") {
	await mkdir(output, { recursive: true });
	await writeFile(
		join(output, "coverage-final.json"),
		JSON.stringify(portable),
	);
} else {
	await publishReports(merged.toJSON(), resolve(output), portable);
}
