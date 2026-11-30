import { repositoryRoot } from "./repository-root.mjs";
import type { ViteUserConfig } from "vitest/config";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = repositoryRoot();
const require = createRequire(resolve(root, "package.json"));
const { loadConfigFromFile }: typeof import("vite") = await import(
	pathToFileURL(createRequire(require.resolve("vitest")).resolve("vite")).href
);
export default async function (): Promise<ViteUserConfig> {
	const configFile = process.env.WALLPAPERDB_COVERAGE_REPO_CONFIG;
	const loaded = await loadConfigFromFile(
		{ command: "serve", mode: "test" },
		configFile,
	);
	if (!loaded) throw new Error(`Could not load configured tier: ${configFile}`);
	const base: ViteUserConfig = loaded.config;
	const test = { ...base.test };
	test.coverage = {
		...test.coverage,
		reporter: test.coverage?.reporter || ["json", "json-summary", "lcov"],
		reportsDirectory: resolve(
			process.env.WALLPAPERDB_COVERAGE_REPO_OUTPUT || "",
			"coverage",
		),
	};
	const originalCoverage = {
		reportsDirectory: base.test?.coverage?.reportsDirectory,
		include: base.test?.coverage?.include,
		exclude: base.test?.coverage?.exclude,
	};
	await writeFile(
		resolve(
			process.env.WALLPAPERDB_COVERAGE_REPO_OUTPUT || "",
			"selection.json",
		),
		JSON.stringify(
			{
				root: process.cwd(),
				configFile,
				originalCoverage,
				test,
			},
			(_, v) => (typeof v === "function" ? "[function preserved]" : v),
			2,
		),
	);
	return {
		...base,
		root: process.cwd(),
		test: {
			...test,
			reporters: ["default", "json"],
			outputFile: {
				json: resolve(
					process.env.WALLPAPERDB_COVERAGE_REPO_OUTPUT || "",
					"tests.json",
				),
			},
		},
	};
}
