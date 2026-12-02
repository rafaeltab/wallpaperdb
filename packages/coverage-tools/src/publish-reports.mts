import type { CoverageMap } from "istanbul-lib-coverage";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const istanbul: typeof import("istanbul-lib-coverage") = require("istanbul-lib-coverage");
const report: {
	createContext(options: { dir: string; coverageMap: CoverageMap }): object;
} = require("@vitest/istanbul-lib-report");
const reporters: { create(name: string): { execute(context: object): void } } =
	require("istanbul-reports");
export const { createCoverageMap } = istanbul;
export async function publishReports(
	map: CoverageMap,
	directory: string,
	json: unknown = map.toJSON(),
) {
	await mkdir(directory, { recursive: true });
	await writeFile(`${directory}/coverage-final.json`, JSON.stringify(json));
	const context = report.createContext({ dir: directory, coverageMap: map });
	for (const name of ["lcovonly", "json-summary", "html"])
		reporters.create(name).execute(context);
}
