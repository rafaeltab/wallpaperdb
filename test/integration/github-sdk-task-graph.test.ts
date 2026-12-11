import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { serviceCompositionTests } from "../helpers/tags.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));

const SDK = "@wallpaperdb/github-sdk";
const TESTER = "@wallpaperdb/github-tester";
const GITHUB_PACKAGES = [SDK, TESTER] as const;

const SHARED_TASKS = [
	"build",
	"lint",
	"check-types",
	"test:unit",
	"test:integration",
	"coverage",
	"check-crap",
] as const;

interface TurboDryTask {
	readonly taskId: string;
	readonly command: string;
	readonly dependencies: readonly string[];
	readonly resolvedTaskDefinition: { readonly cache: boolean };
}

function loadPlan(): Map<string, TurboDryTask> {
	const stdout = execFileSync(
		path.join(repository, "node_modules/.bin/turbo"),
		[
			"run",
			...SHARED_TASKS,
			...GITHUB_PACKAGES.map((name) => `--filter=${name}`),
			"--dry=json",
		],
		{
			cwd: repository,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			timeout: 60_000,
		},
	);
	const plan: { tasks: TurboDryTask[] } = JSON.parse(stdout);
	return new Map(plan.tasks.map((task) => [task.taskId, task]));
}

const plan = loadPlan();

function requireTask(taskId: string): TurboDryTask {
	const task = plan.get(taskId);
	if (!task) throw new Error(`Missing Turbo task in dry-run plan: ${taskId}`);
	return task;
}

function transitiveDependencies(taskId: string): string[] {
	const visited = new Set<string>();
	const pending = [...requireTask(taskId).dependencies];
	for (let current = pending.pop(); current; current = pending.pop()) {
		if (visited.has(current)) continue;
		visited.add(current);
		pending.push(...requireTask(current).dependencies);
	}
	return [...visited];
}

function declaredDependencies(name: string): string[] {
	const manifest: Record<string, Record<string, string> | undefined> =
		JSON.parse(
			readFileSync(
				path.join(
					repository,
					"packages",
					name.replace("@wallpaperdb/", ""),
					"package.json",
				),
				"utf8",
			),
		);
	return [
		"dependencies",
		"devDependencies",
		"peerDependencies",
		"optionalDependencies",
	].flatMap((field) => Object.keys(manifest[field] ?? {}));
}

const isFactory = (name: string) => name.startsWith("@wallpaperdb/factory");

describe("GitHub SDK and tester workspaces", serviceCompositionTests, () => {
	test.each(
		GITHUB_PACKAGES.flatMap((name) =>
			SHARED_TASKS.map((task) => `${name}#${task}`),
		),
	)(
		"%s runs a package script through the shared cached task graph",
		(taskId) => {
			const task = requireTask(taskId);

			expect(task.command).not.toBe("<NONEXISTENT>");
			expect(task.resolvedTaskDefinition.cache).toBe(true);
		},
	);

	test("the tester is built on the SDK", () => {
		expect(declaredDependencies(TESTER)).toContain(SDK);
		expect(requireTask(`${TESTER}#build`).dependencies).toContain(
			`${SDK}#build`,
		);
	});

	test.each(GITHUB_PACKAGES)("%s declares no Factory package", (name) => {
		expect(declaredDependencies(name).filter(isFactory)).toEqual([]);
	});

	test.each(
		GITHUB_PACKAGES.flatMap((name) =>
			SHARED_TASKS.map((task) => `${name}#${task}`),
		),
	)("%s needs no Factory task", (taskId) => {
		expect(transitiveDependencies(taskId).filter(isFactory)).toEqual([]);
	});
});
