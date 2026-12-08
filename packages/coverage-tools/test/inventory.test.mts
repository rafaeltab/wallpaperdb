import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, matchesGlob } from "node:path";
import { expect, test } from "vitest";
import { coverageWorkspaces } from "../dist/inventory.mjs";
import { fileURLToPath } from "node:url";
import {
	serviceCompositionTests,
	functionalDetailTests,
} from "./helpers/tags.mts";

// classification/uncertain: detail/unit — reads and writes temp files on the real filesystem, which the glossary lists as infrastructure; is driven-adapter/integration the better fit?
test(
	"only non-root workspaces with a coverage script supply reports",
	functionalDetailTests,
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "coverage-inventory-"));
		t.onTestFinished(() => rm(root, { recursive: true, force: true }));
		await writeFile(
			join(root, "pnpm-workspace.yaml"),
			"packages: [apps/*, infra]\n",
		);
		for (const [directory, name, scripts] of [
			[".", "repository", { coverage: "merge --workspaces" }],
			["apps/test-only", "test-only", { "test:unit": "vitest run" }],
			["infra", "infra", { coverage: "merge report.json" }],
		] as const) {
			await mkdir(join(root, directory), { recursive: true });
			await writeFile(
				join(root, directory, "package.json"),
				JSON.stringify({ name, scripts }),
			);
		}
		expect(await coverageWorkspaces(root)).toEqual([
			{ directory: "infra", name: "infra" },
		]);
	},
);

test(
	"the root coverage graph runs every declared producer and caches each report at its owning task",
	serviceCompositionTests,
	async () => {
		const root = fileURLToPath(new URL("../../../", import.meta.url));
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
		const workspaces = await coverageWorkspaces(root);
		expect(
			rootMerge?.dependencies.filter((id) => id.endsWith("#coverage")).sort(),
		).toEqual(workspaces.map(({ name }) => `${name}#coverage`).sort());
		for (const { name } of workspaces) {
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
