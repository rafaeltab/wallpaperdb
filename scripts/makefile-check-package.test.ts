import { expect, test } from "vitest";
import { make, output, plannedTasks } from "./lib/make-dry-run.ts";
import { commandTests } from "./test-tags.ts";

test("check-package requires a workspace", commandTests, () => {
	const result = make("check-package");
	expect(result.status).not.toBe(0);
	expect(result.stderr).toMatch(
		/check-package requires PACKAGE, e\.g\. make check-package PACKAGE=web/,
	);
});

test.each([
	["asset", ["test:unit", "test:integration", "lint:architecture"], "config"],
	["auth", ["test:unit"], "openapi"],
])(
	"check-package checks only the %s workspace and builds what it needs",
	commandTests,
	(workspace, workspaceTasks, dependency) => {
		const taskIds = plannedTasks("check-package", workspace).map(
			(task: { taskId: string }) => task.taskId,
		);
		for (const task of [
			"build",
			"lint",
			"check-types",
			"format:check",
			"coverage",
			"check-crap",
			...workspaceTasks,
		]) {
			expect(taskIds).toContain(`@wallpaperdb/${workspace}#${task}`);
		}
		expect(taskIds).toContain(`@wallpaperdb/${dependency}#build`);
		expect(
			taskIds.filter(
				(taskId: string) =>
					/#(coverage|check-crap|format:check|lint)$/.test(taskId) &&
					!taskId.startsWith(`@wallpaperdb/${workspace}#`) &&
					!taskId.startsWith("//#"),
			),
		).toEqual([]);
		expect(taskIds).not.toContain("//#lint:dead-code");
	},
);

test(
	"check-package validates the CRAP limit first and queues Docker only for integration suites",
	commandTests,
	() => {
		const commands = (workspace: string) =>
			output("check-package", `PACKAGE=${workspace}`)
				.split("\n")
				.filter(Boolean);
		const [validate, check] = commands("asset");
		expect(validate).toMatch(/run crap:validate --filter=\/\/ /);
		expect(check).toMatch(
			/node scripts\/docker-validation\.ts --label check-package -- .*run build lint lint:architecture check-types format:check test:unit test:integration coverage check-crap --filter=@wallpaperdb\/asset /,
		);
		expect(commands("auth")[1]).not.toMatch(/docker-validation/);
	},
);

test.each([
	["4 tasks by default", [], 4],
	["CHECK_PACKAGE_CONCURRENCY tasks", ["CHECK_PACKAGE_CONCURRENCY=6"], 6],
	["COVERAGE_TURBO_CONCURRENCY tasks", ["COVERAGE_TURBO_CONCURRENCY=8"], 8],
	["1 task when CI_CONCURRENCY is 1", ["CI_CONCURRENCY=1"], 1],
	["1 task when COVERAGE_CONCURRENCY is 1", ["COVERAGE_CONCURRENCY=1"], 1],
])("check-package runs at most %s", commandTests, (_, settings, limit) => {
	expect(output("check-package", "PACKAGE=asset", ...settings)).toMatch(
		new RegExp(
			`check-crap --filter=@wallpaperdb/asset .*--concurrency=${limit}$`,
			"m",
		),
	);
});
