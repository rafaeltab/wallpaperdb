import { execFileSync } from "node:child_process";
import { matchesGlob, relative, resolve } from "node:path";
import { expect, test } from "vitest";
import { coverageWorkspaces } from "../dist/inventory.mjs";
import { fileURLToPath } from "node:url";

test("the root coverage graph runs every declared producer and caches each report at its owning task", async () => {
	const root = fileURLToPath(new URL("../../../", import.meta.url));
	const plan = JSON.parse(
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
	const tasks = new Map<string, { cache: boolean; outputs: string[] }>(
		plan.tasks.map(
			(task: { taskId: string; resolvedTaskDefinition: unknown }) => [
				task.taskId,
				task.resolvedTaskDefinition,
			],
		),
	);
	for (const {
		name,
		directory,
		reports,
		tasks: tiers,
	} of await coverageWorkspaces(root)) {
		for (const tier of tiers)
			expect(tasks.has(`${name}#test:${tier}`), name).toBe(true);
		if (reports.length) {
			const merge = tasks.get(`${name}#coverage`);
			expect(merge, name).toBeDefined();
			if (merge?.cache)
				expect(
					merge.outputs.some((glob) =>
						matchesGlob("coverage/workspace/coverage-final.json", glob),
					),
					name,
				).toBe(true);
		}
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
