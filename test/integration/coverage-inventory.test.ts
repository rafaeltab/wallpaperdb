import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, matchesGlob, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { serviceCompositionTests } from "../helpers/tags.ts";

async function coverageWorkspaceNames(root: string): Promise<string[]> {
	const entries: { name?: string; path: string }[] = JSON.parse(
		execFileSync("pnpm", ["ls", "-r", "--depth", "-1", "--json"], {
			cwd: root,
			encoding: "utf8",
		}),
	);
	const resolvedRoot = resolve(root);
	const names: string[] = [];
	for (const entry of entries) {
		if (resolve(entry.path) === resolvedRoot) continue;
		const manifest: { name?: string; scripts?: Record<string, string> } =
			JSON.parse(await readFile(join(entry.path, "package.json"), "utf8"));
		if (!manifest.scripts?.coverage) continue;
		if (!manifest.name) {
			throw new Error(`Missing workspace name in ${entry.path}/package.json`);
		}
		names.push(manifest.name);
	}
	return names.sort();
}

test(
	"the root coverage graph runs every declared producer and caches each report at its owning task",
	serviceCompositionTests,
	async () => {
		const root = fileURLToPath(new URL("../../", import.meta.url));
		const plan: {
			tasks: {
				taskId: string;
				dependencies: string[];
				resolvedTaskDefinition: { cache: boolean; outputs: string[] };
			}[];
		} = JSON.parse(
			execFileSync(
				"make",
				[
					"--no-print-directory",
					"coverage-tasks",
					"COVERAGE_TASK=coverage",
					"COVERAGE_FILTERS=--filter=// --dry=json",
				],
				{ cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
			),
		);
		const tasks = new Map(plan.tasks.map((task) => [task.taskId, task]));
		const rootMerge = tasks.get("//#coverage");
		expect(rootMerge?.dependencies).toBeDefined();
		expect(rootMerge?.dependencies).toEqual(
			expect.arrayContaining([
				"//#test:integration",
				"@wallpaperdb/infra-local#test:unit",
			]),
		);
		const workspaceNames = await coverageWorkspaceNames(root);
		expect(
			rootMerge?.dependencies.filter((id) => id.endsWith("#coverage")).sort(),
		).toEqual(workspaceNames.map((name) => `${name}#coverage`));
		for (const name of workspaceNames) {
			const merge = tasks.get(`${name}#coverage`)?.resolvedTaskDefinition;
			expect(merge, name).toBeDefined();
			if (merge?.cache)
				expect(
					merge.outputs.some((glob) =>
						matchesGlob("coverage/workspace/coverage-final.json", glob),
					),
					name,
				).toBe(true);
		}
	},
);
