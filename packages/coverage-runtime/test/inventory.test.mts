import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { matchesGlob, relative, resolve } from "node:path";
import { expect, test } from "vitest";
import { coverageWorkspaces } from "../dist/inventory.mjs";
import { repositoryRoot } from "../dist/repository-root.mjs";

test("the root coverage task depends on every maintained unit and integration task", async () => {
	const root = repositoryRoot();
	const workspaces = await coverageWorkspaces(root);
	const turbo = JSON.parse(await readFile(resolve(root, "turbo.json"), "utf8"));
	const tests = turbo.tasks["//#coverage"].dependsOn.filter((task: string) =>
		task.includes("#test:"),
	);
	expect(tests.sort()).toEqual(
		workspaces
			.flatMap(({ name, tasks }) => tasks.map((task) => `${name}#test:${task}`))
			.sort(),
	);
});

test("cached test tasks declare every report the merge expects", async () => {
	const root = repositoryRoot();
	const plan = JSON.parse(
		execFileSync(
			"make",
			[
				"--no-print-directory",
				"coverage-tasks",
				"COVERAGE_TASK=coverage",
				"COVERAGE_FILTERS=--filter=// --dry=json",
			],
			{ cwd: root, encoding: "utf8" },
		),
	);
	const tasks = new Map<string, { cache: boolean; outputs: string[] }>(
		plan.tasks.map(
			(task: { taskId: string; resolvedTaskDefinition: unknown }) => [
				task.taskId,
				task.resolvedTaskDefinition,
			],
		),
	);
	for (const { name, directory, reports } of await coverageWorkspaces(root)) {
		for (const report of reports) {
			const path = relative(directory, report);
			const tier = path.split("/")[1];
			const task = tasks.get(`${name}#test:${tier}`);
			expect(task, path).toBeDefined();
			if (task?.cache)
				expect(
					task.outputs.some((glob) =>
						matchesGlob(`${path}/coverage-final.json`, glob),
					),
					report,
				).toBe(true);
		}
	}
});
