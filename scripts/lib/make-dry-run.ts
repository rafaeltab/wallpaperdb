import { spawnSync } from "node:child_process";
import { expect } from "vitest";

// Do not inherit selectors or dry-run flags from the parent make invocation.
export const env: NodeJS.ProcessEnv = {
	...process.env,
	MAKEFLAGS: "",
	MFLAGS: "",
	MAKELEVEL: "0",
};
for (const selector of [
	"PACKAGE",
	"SERVICE",
	"DB",
	"SCRIPT",
	"ARGS",
	"FORCE",
	"AFFECTED",
	"CI_CONCURRENCY",
	"COVERAGE_CONCURRENCY",
	"COVERAGE_DOCKER_CONCURRENCY",
	"COVERAGE_TURBO_CONCURRENCY",
	"CRAP_THRESHOLD",
	"COMPACT_OUTPUT",
	"CI_OUTPUT_LOGS",
	"TURBO_NO_UPDATE_NOTIFIER",
]) {
	delete env[selector];
}

export function make(...args: string[]) {
	return spawnSync("make", ["--no-print-directory", "-n", ...args], {
		encoding: "utf8",
		env,
	});
}
export function output(...args: string[]) {
	const result = make(...args);
	expect(result.status, result.stderr).toBe(0);
	return result.stdout;
}
export function plannedTasks(target: string, workspace: string) {
	const packageName = workspace === "root" ? "//" : `@wallpaperdb/${workspace}`;
	const result = spawnSync(
		"make",
		[
			"--no-print-directory",
			target,
			`PACKAGE=${workspace}`,
			`TURBO_FLAGS=--filter=${packageName} --dry=json`,
		],
		// Turbo dry-run plans include whole-checkout inputs and exceed the 1 MiB default.
		{ encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 },
	);
	expect(result.status, result.stderr).toBe(0);
	return JSON.parse(result.stdout).tasks;
}

export function plannedTask(
	target: string,
	workspace: string,
	taskName: string,
) {
	const packageName = workspace === "root" ? "//" : `@wallpaperdb/${workspace}`;
	const task = plannedTasks(target, workspace).find(
		(entry: { taskId: string }) =>
			entry.taskId === `${packageName}#${taskName}`,
	);
	expect(task, `${workspace} must plan ${taskName}`).toBeTruthy();
	return task;
}
