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

/** Runs a target for real, unlike `make`. */
export function runMake(args: string[], childEnv = env) {
	return spawnSync("make", ["--no-print-directory", ...args], {
		encoding: "utf8",
		env: childEnv,
		// Turbo dry-run plans include whole-checkout inputs and exceed the 1 MiB default.
		maxBuffer: 64 * 1024 * 1024,
	});
}

function successfulOutput(result: ReturnType<typeof runMake>) {
	expect(result.status, result.stderr).toBe(0);
	return result.stdout;
}

export function runOutput(args: string[], childEnv = env) {
	return successfulOutput(runMake(args, childEnv));
}

export function make(...args: string[]) {
	return runMake(["-n", ...args]);
}
export function output(...args: string[]) {
	return successfulOutput(make(...args));
}

/** Returns the tasks of a target whose arguments select a Turbo JSON dry run. */
export function turboPlan(args: string[], childEnv = env) {
	return JSON.parse(runOutput(args, childEnv)).tasks;
}
export function plannedTasks(target: string, workspace: string) {
	const packageName = workspace === "root" ? "//" : `@wallpaperdb/${workspace}`;
	return turboPlan([
		target,
		`PACKAGE=${workspace}`,
		`TURBO_FLAGS=--filter=${packageName} --dry=json`,
	]);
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
