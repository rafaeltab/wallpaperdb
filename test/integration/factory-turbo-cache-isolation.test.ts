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
	"crap",
	"check-crap",
] as const;

interface TurboDryTask {
	readonly taskId: string;
	readonly package: string;
	readonly task: string;
	readonly directory: string;
	readonly inputs: Record<string, string>;
	readonly dependencies: readonly string[];
	readonly resolvedTaskDefinition: {
		readonly cache: boolean;
	};
}

interface TurboDryRun {
	readonly globalCacheInputs: {
		readonly files: Record<string, string>;
	};
	readonly tasks: readonly TurboDryTask[];
}

function loadFactoryDryRun(): {
	readonly globalFiles: readonly string[];
	readonly tasksById: Map<string, TurboDryTask>;
} {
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
	const globalFiles = Object.keys(parsed.globalCacheInputs.files).map((file) =>
		path.posix.normalize(file),
	);
	return {
		globalFiles,
		tasksById: new Map(parsed.tasks.map((task) => [task.taskId, task])),
	};
}

const { globalFiles, tasksById } = loadFactoryDryRun();

function requireTask(taskId: string): TurboDryTask {
	const task = tasksById.get(taskId);
	if (!task) {
		throw new Error(`Missing Turbo task in dry-run plan: ${taskId}`);
	}
	return task;
}

function normalizedInputs(task: TurboDryTask): string[] {
	const base = task.directory || ".";
	return Object.keys(task.inputs).map((input) =>
		path.posix.normalize(path.posix.join(base, input)),
	);
}

function transitiveDependencies(taskId: string): Set<string> {
	const root = requireTask(taskId);
	const visited = new Set<string>();
	const stack = [...root.dependencies];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current || visited.has(current)) continue;
		visited.add(current);
		const node = requireTask(current);
		for (const dependency of node.dependencies) {
			if (!visited.has(dependency)) stack.push(dependency);
		}
	}
	return visited;
}

function transitiveInputs(taskId: string): string[] {
	const collected = new Set<string>(globalFiles);
	for (const id of [taskId, ...transitiveDependencies(taskId)]) {
		const node = requireTask(id);
		for (const input of normalizedInputs(node)) {
			collected.add(input);
		}
	}
	return [...collected];
}

function packageDirectoryPrefix(pkg: string): string {
	return pkg === "@wallpaperdb/factory"
		? "apps/factory/"
		: `packages/${pkg.replace("@wallpaperdb/", "")}/`;
}

function packageTaskIds(pkg: string): string[] {
	return CHECKED_TASKS.map((taskName) => `${pkg}#${taskName}`);
}

function expectIsolatedFrom(
	isolatedPackages: readonly string[],
	forbiddenPackages: readonly string[],
	label: string,
): void {
	const forbiddenPrefixes = forbiddenPackages.map(packageDirectoryPrefix);
	for (const pkg of isolatedPackages) {
		for (const taskId of packageTaskIds(pkg)) {
			const deps = [...transitiveDependencies(taskId)];
			const leakedDeps = deps.filter((dep) =>
				forbiddenPackages.some((forbidden) => dep.startsWith(`${forbidden}#`)),
			);
			expect(
				leakedDeps,
				`${taskId} must not depend transitively on ${label}`,
			).toEqual([]);

			const leakedInputs = transitiveInputs(taskId).filter((input) =>
				forbiddenPrefixes.some((prefix) => input.startsWith(prefix)),
			);
			expect(
				leakedInputs,
				`${taskId} must not include ${label} files in transitive or global inputs`,
			).toEqual([]);
		}
	}
}

describe("Factory Turbo cache isolation", serviceCompositionTests, () => {
	test("enables Turbo caching on every Factory task", () => {
		for (const pkg of FACTORY_PACKAGES) {
			for (const taskId of packageTaskIds(pkg)) {
				const task = requireTask(taskId);
				expect(
					task.resolvedTaskDefinition.cache,
					`${taskId} must have Turbo caching enabled`,
				).toBe(true);
			}
		}
	});

	test("excludes Factory workspace files from root globalDependencies", () => {
		const factoryPrefixes = FACTORY_PACKAGES.map(packageDirectoryPrefix);
		const globalFactoryFiles = globalFiles.filter((file) =>
			factoryPrefixes.some((prefix) => file.startsWith(prefix)),
		);
		expect(
			globalFactoryFiles,
			"root globalDependencies must not include Factory workspace files",
		).toEqual([]);
	});

	test("tracks owning source inputs for Factory package builds", () => {
		for (const pkg of [
			"@wallpaperdb/factory-frontend",
			"@wallpaperdb/factory-adapter-t3",
			"@wallpaperdb/factory-capabilities",
		] as const) {
			const prefix = `${packageDirectoryPrefix(pkg)}src/`;
			const buildInputs = normalizedInputs(requireTask(`${pkg}#build`));
			expect(
				buildInputs.some((input) => input.startsWith(prefix)),
				`${pkg}#build must track source files under ${prefix}`,
			).toBe(true);
		}
	});

	test("editing Factory frontend does not invalidate HTTP contract, capabilities, platform, or adapters", () => {
		expectIsolatedFrom(
			[
				"@wallpaperdb/factory-http-contract",
				"@wallpaperdb/factory-capabilities",
				"@wallpaperdb/factory-platform",
				...ADAPTER_PACKAGES,
			],
			["@wallpaperdb/factory-frontend"],
			"factory-frontend",
		);
	});

	test("editing the T3 adapter does not invalidate HTTP contract, frontend, capabilities, platform, or sibling adapters", () => {
		expectIsolatedFrom(
			[
				"@wallpaperdb/factory-http-contract",
				"@wallpaperdb/factory-frontend",
				"@wallpaperdb/factory-capabilities",
				"@wallpaperdb/factory-platform",
				"@wallpaperdb/factory-adapter-git",
				"@wallpaperdb/factory-adapter-store",
				"@wallpaperdb/factory-adapter-github",
			],
			["@wallpaperdb/factory-adapter-t3"],
			"factory-adapter-t3",
		);
	});

	test("editing Factory backend capabilities, platform, adapters, or app does not invalidate HTTP contract or frontend", () => {
		expectIsolatedFrom(
			["@wallpaperdb/factory-http-contract", "@wallpaperdb/factory-frontend"],
			[
				"@wallpaperdb/factory-capabilities",
				"@wallpaperdb/factory-platform",
				...ADAPTER_PACKAGES,
				"@wallpaperdb/factory",
			],
			"Factory backend packages",
		);
	});

	test("maintains strict task acyclicity across the Factory Turbo task graph", () => {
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
			for (const dep of requireTask(taskId).dependencies) {
				visit(dep, [...trail, taskId]);
			}
			visiting.delete(taskId);
			visited.add(taskId);
		}

		for (const taskId of tasksById.keys()) {
			visit(taskId, []);
		}
		expect(cycles, "Factory Turbo task graph must be acyclic").toEqual([]);
	});

	test("enforces zero cross-adapter or upward package dependencies across Factory adapters", () => {
		for (const adapter of ADAPTER_PACKAGES) {
			expectIsolatedFrom(
				[adapter],
				[
					...ADAPTER_PACKAGES.filter((other) => other !== adapter),
					"@wallpaperdb/factory-frontend",
					"@wallpaperdb/factory",
				],
				"sibling adapters, frontend, or apps/factory",
			);
		}
	});
});
