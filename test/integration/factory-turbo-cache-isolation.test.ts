import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { serviceCompositionTests } from "../helpers/tags.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));

const FACTORY_PACKAGES = [
	"@wallpaperdb/factory-http-contract",
	"@wallpaperdb/factory-frontend",
	"@wallpaperdb/factory-capabilities",
	"@wallpaperdb/factory-platform",
	"@wallpaperdb/factory-adapter-git",
	"@wallpaperdb/factory-adapter-store",
	"@wallpaperdb/factory-adapter-github",
	"@wallpaperdb/factory-adapter-t3",
	"@wallpaperdb/factory",
] as const;

const ADAPTER_PACKAGES = [
	"@wallpaperdb/factory-adapter-git",
	"@wallpaperdb/factory-adapter-store",
	"@wallpaperdb/factory-adapter-github",
	"@wallpaperdb/factory-adapter-t3",
] as const;

const CHECKED_TASKS = [
	"build",
	"lint",
	"check-types",
	"test:unit",
	"test:integration",
	"coverage",
] as const;

interface TurboDryTask {
	readonly taskId: string;
	readonly package: string;
	readonly task: string;
	readonly directory: string;
	readonly inputs: Record<string, string>;
	readonly dependencies: readonly string[];
}

interface TurboDryRun {
	readonly tasks: readonly TurboDryTask[];
}

function loadFactoryDryRun(): Map<string, TurboDryTask> {
	const turboBin = path.join(repository, "node_modules/.bin/turbo");
	const args = [
		"run",
		...CHECKED_TASKS,
		...FACTORY_PACKAGES.map((pkg) => `--filter=${pkg}`),
		"--dry=json",
	];
	const stdout = execFileSync(turboBin, args, {
		cwd: repository,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		timeout: 60_000,
	});
	const parsed = JSON.parse(stdout) as TurboDryRun;
	return new Map(parsed.tasks.map((task) => [task.taskId, task]));
}

const tasksById = loadFactoryDryRun();

function normalizedInputs(task: TurboDryTask): string[] {
	const base = task.directory || ".";
	return Object.keys(task.inputs).map((input) =>
		path.posix.normalize(path.posix.join(base, input)),
	);
}

function transitiveDependencies(taskId: string): Set<string> {
	const visited = new Set<string>();
	const stack = [...(tasksById.get(taskId)?.dependencies ?? [])];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current || visited.has(current)) continue;
		visited.add(current);
		const node = tasksById.get(current);
		if (!node) continue;
		for (const dependency of node.dependencies) {
			if (!visited.has(dependency)) stack.push(dependency);
		}
	}
	return visited;
}

function transitiveInputs(taskId: string): string[] {
	const collected = new Set<string>();
	for (const id of [taskId, ...transitiveDependencies(taskId)]) {
		const node = tasksById.get(id);
		if (!node) continue;
		for (const input of normalizedInputs(node)) {
			collected.add(input);
		}
	}
	return [...collected];
}

function packageTaskIds(pkg: string): string[] {
	return CHECKED_TASKS.map((taskName) => `${pkg}#${taskName}`);
}

describe("Factory Turbo cache isolation", serviceCompositionTests, () => {
	test("includes all Factory tasks and tracks representative source files in their owning build inputs", () => {
		for (const pkg of FACTORY_PACKAGES) {
			for (const taskId of packageTaskIds(pkg)) {
				expect(tasksById.has(taskId), `missing Turbo task ${taskId}`).toBe(
					true,
				);
			}
		}

		const frontendBuild = tasksById.get("@wallpaperdb/factory-frontend#build");
		const t3Build = tasksById.get("@wallpaperdb/factory-adapter-t3#build");
		const capabilitiesBuild = tasksById.get(
			"@wallpaperdb/factory-capabilities#build",
		);

		expect(frontendBuild).toBeDefined();
		expect(t3Build).toBeDefined();
		expect(capabilitiesBuild).toBeDefined();

		expect(normalizedInputs(frontendBuild as TurboDryTask)).toContain(
			"packages/factory-frontend/src/main.tsx",
		);
		expect(normalizedInputs(t3Build as TurboDryTask)).toContain(
			"packages/factory-adapter-t3/src/planner-message.ts",
		);
		expect(normalizedInputs(capabilitiesBuild as TurboDryTask)).toContain(
			"packages/factory-capabilities/src/capabilities/job/index.ts",
		);
	});

	test("editing Factory frontend does not invalidate HTTP contract, capabilities, platform, or adapters", () => {
		const isolatedPackages = [
			"@wallpaperdb/factory-http-contract",
			"@wallpaperdb/factory-capabilities",
			"@wallpaperdb/factory-platform",
			...ADAPTER_PACKAGES,
		] as const;

		for (const pkg of isolatedPackages) {
			for (const taskId of packageTaskIds(pkg)) {
				const deps = [...transitiveDependencies(taskId)];
				const frontendDeps = deps.filter((dep) =>
					dep.startsWith("@wallpaperdb/factory-frontend#"),
				);
				expect(
					frontendDeps,
					`${taskId} must not depend transitively on factory-frontend`,
				).toEqual([]);

				const frontendInputs = transitiveInputs(taskId).filter((input) =>
					input.startsWith("packages/factory-frontend/"),
				);
				expect(
					frontendInputs,
					`${taskId} must not include factory-frontend files in inputs`,
				).toEqual([]);
			}
		}
	});

	test("editing the T3 adapter does not invalidate HTTP contract, frontend, capabilities, platform, or sibling adapters", () => {
		const isolatedPackages = [
			"@wallpaperdb/factory-http-contract",
			"@wallpaperdb/factory-frontend",
			"@wallpaperdb/factory-capabilities",
			"@wallpaperdb/factory-platform",
			"@wallpaperdb/factory-adapter-git",
			"@wallpaperdb/factory-adapter-store",
			"@wallpaperdb/factory-adapter-github",
		] as const;

		for (const pkg of isolatedPackages) {
			for (const taskId of packageTaskIds(pkg)) {
				const deps = [...transitiveDependencies(taskId)];
				const t3Deps = deps.filter((dep) =>
					dep.startsWith("@wallpaperdb/factory-adapter-t3#"),
				);
				expect(
					t3Deps,
					`${taskId} must not depend transitively on factory-adapter-t3`,
				).toEqual([]);

				const t3Inputs = transitiveInputs(taskId).filter((input) =>
					input.startsWith("packages/factory-adapter-t3/"),
				);
				expect(
					t3Inputs,
					`${taskId} must not include factory-adapter-t3 files in inputs`,
				).toEqual([]);
			}
		}
	});

	test("editing Factory backend capabilities, platform, adapters, or app does not invalidate HTTP contract or frontend", () => {
		const isolatedPackages = [
			"@wallpaperdb/factory-http-contract",
			"@wallpaperdb/factory-frontend",
		] as const;
		const backendPackages = [
			"@wallpaperdb/factory-capabilities",
			"@wallpaperdb/factory-platform",
			...ADAPTER_PACKAGES,
			"@wallpaperdb/factory",
		] as const;
		const backendPrefixes = [
			"packages/factory-capabilities/",
			"packages/factory-platform/",
			"packages/factory-adapter-",
			"apps/factory/",
		] as const;

		for (const pkg of isolatedPackages) {
			for (const taskId of packageTaskIds(pkg)) {
				const deps = [...transitiveDependencies(taskId)];
				const backendDeps = deps.filter((dep) =>
					backendPackages.some((backend) => dep.startsWith(`${backend}#`)),
				);
				expect(
					backendDeps,
					`${taskId} must not depend transitively on Factory backend packages`,
				).toEqual([]);

				const backendInputs = transitiveInputs(taskId).filter((input) =>
					backendPrefixes.some((prefix) => input.startsWith(prefix)),
				);
				expect(
					backendInputs,
					`${taskId} must not include Factory backend files in inputs`,
				).toEqual([]);
			}
		}
	});

	test("maintains strict task acyclicity and zero cross-adapter or upward package dependencies", () => {
		const visiting = new Set<string>();
		const visited = new Set<string>();
		const cycles: string[] = [];

		function visit(taskId: string, trail: string[]) {
			if (visiting.has(taskId)) {
				cycles.push([...trail, taskId].join(" -> "));
				return;
			}
			if (visited.has(taskId)) return;
			visiting.add(taskId);
			for (const dep of tasksById.get(taskId)?.dependencies ?? []) {
				visit(dep, [...trail, taskId]);
			}
			visiting.delete(taskId);
			visited.add(taskId);
		}

		for (const taskId of tasksById.keys()) {
			visit(taskId, []);
		}
		expect(cycles, "Factory Turbo task graph must be acyclic").toEqual([]);

		for (const adapter of ADAPTER_PACKAGES) {
			const forbiddenPackages = [
				...ADAPTER_PACKAGES.filter((other) => other !== adapter),
				"@wallpaperdb/factory-frontend",
				"@wallpaperdb/factory",
			];
			const forbiddenPrefixes = forbiddenPackages.map((pkg) =>
				pkg === "@wallpaperdb/factory"
					? "apps/factory/"
					: `packages/${pkg.replace("@wallpaperdb/", "")}/`,
			);

			for (const taskId of packageTaskIds(adapter)) {
				const deps = [...transitiveDependencies(taskId)];
				const forbiddenDeps = deps.filter((dep) =>
					forbiddenPackages.some((pkg) => dep.startsWith(`${pkg}#`)),
				);
				expect(
					forbiddenDeps,
					`${taskId} must not depend on sibling adapters, frontend, or apps/factory`,
				).toEqual([]);

				const forbiddenInputs = transitiveInputs(taskId).filter((input) =>
					forbiddenPrefixes.some((prefix) => input.startsWith(prefix)),
				);
				expect(
					forbiddenInputs,
					`${taskId} must not include files from sibling adapters, frontend, or apps/factory`,
				).toEqual([]);
			}
		}
	});
});
