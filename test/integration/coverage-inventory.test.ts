import { execFileSync } from "node:child_process";
import { matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { coverageWorkspaces } from "../../packages/coverage-tools/dist/inventory.mjs";
import { serviceCompositionTests } from "../helpers/tags.ts";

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
