import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type TestContext, test } from "vitest";
import { isolatedTurboEnvironment } from "./lib/turbo-environment.ts";
import { functionalDetailTests, serviceCompositionTests } from "./test-tags.ts";

// Do not inherit selectors or dry-run flags from the parent make invocation.
const env: NodeJS.ProcessEnv = {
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

function make(...args: string[]) {
	return spawnSync("make", ["--no-print-directory", "-n", ...args], {
		encoding: "utf8",
		env,
	});
}
function output(...args: string[]) {
	const result = make(...args);
	expect(result.status, result.stderr).toBe(0);
	return result.stdout;
}
function plannedTasks(target: string, workspace: string) {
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

function plannedTask(target: string, workspace: string, taskName: string) {
	const packageName = workspace === "root" ? "//" : `@wallpaperdb/${workspace}`;
	const task = plannedTasks(target, workspace).find(
		(entry: { taskId: string }) =>
			entry.taskId === `${packageName}#${taskName}`,
	);
	expect(task, `${workspace} must plan ${taskName}`).toBeTruthy();
	return task;
}

function workspaceFixture(t: TestContext & object) {
	const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-make-selector-"));
	t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	copyFileSync("Makefile", join(directory, "Makefile"));
	writeFileSync(
		join(directory, "pnpm-workspace.yaml"),
		"packages:\n  - packages/*\n",
	);
	for (const [path, name, marker] of [
		[directory, "@wallpaperdb/root", "root"],
		[join(directory, "packages/probe"), "@wallpaperdb/probe", "child"],
	]) {
		mkdirSync(path, { recursive: true });
		writeFileSync(
			join(path, "package.json"),
			JSON.stringify({
				name,
				private: true,
				scripts: { probe: "node probe.mjs" },
			}),
		);
		writeFileSync(
			join(path, "probe.mjs"),
			`console.log(JSON.stringify({ workspace: ${JSON.stringify(marker)}, args: process.argv.slice(2) }));\n`,
		);
	}
	return directory;
}

for (const [workspace, marker] of [
	["root", "root"],
	["probe", "child"],
]) {
	test(
		`one-off scripts execute in the ${workspace} workspace and forward arguments`,
		serviceCompositionTests,
		(t) => {
			const result = spawnSync(
				"make",
				[
					"--no-print-directory",
					"run",
					`PACKAGE=${workspace}`,
					"SCRIPT=probe",
					"ARGS=hello --flag",
					"SHELL=/bin/sh",
				],
				{
					cwd: workspaceFixture(t),
					encoding: "utf8",
					env,
				},
			);
			expect(result.status, result.stdout + result.stderr).toBe(0);
			expect(
				result.stdout
					.split("\n")
					.includes(
						JSON.stringify({ workspace: marker, args: ["hello", "--flag"] }),
					),
				result.stdout,
			).toBeTruthy();
		},
	);
}

test(
	"one-off scripts fail when a workspace directory has no matching package",
	serviceCompositionTests,
	(t) => {
		const directory = workspaceFixture(t);
		writeFileSync(
			join(directory, "packages/probe/package.json"),
			JSON.stringify({ name: "@other/probe", private: true }),
		);
		const result = spawnSync(
			"make",
			[
				"--no-print-directory",
				"run",
				"PACKAGE=probe",
				"SCRIPT=probe",
				"SHELL=/bin/sh",
			],
			{
				cwd: directory,
				encoding: "utf8",
				env,
			},
		);
		expect(result.status, result.stdout + result.stderr).not.toBe(0);
		expect(result.stdout + result.stderr).toMatch(/No projects matched/);
	},
);

test(
	"Compose image plans and prebuilt startup are explicit opt-ins",
	serviceCompositionTests,
	() => {
		expect(output("apps-build", "ARGS=--print")).toMatch(/ build --print\s*$/);
		expect(output("apps-start", "ARGS=--no-build")).toMatch(
			/ up -d --no-build\s*$/,
		);
		expect(output("apps-start")).toMatch(/ up -d --build\s*$/);
	},
);

test(
	"the mutation summary reads the services Turbo selects, or only those a change affects",
	serviceCompositionTests,
	() => {
		expect(output("mutation-summary", "PACKAGE=user")).toMatch(
			/run test:mutation --filter=@wallpaperdb\/user +--dry=json \| node scripts\/mutation-summary\.ts/,
		);
		expect(output("mutation-summary", "AFFECTED=1")).toMatch(
			/run test:mutation +--affected --dry=json \| node scripts\/mutation-summary\.ts/,
		);
	},
);

test(
	"workspace actions support optional package scoping",
	serviceCompositionTests,
	() => {
		expect(output("build")).toMatch(/run build(?!.*--filter)/);
		expect(output("build", "PACKAGE=web")).toMatch(
			/run build .*--filter=@wallpaperdb\/web/,
		);
		expect(output("check-types", "PACKAGE=ingestor")).toMatch(
			/run check-types .*--filter=@wallpaperdb\/ingestor/,
		);
		expect(output("check-types", "PACKAGE=ingestor")).not.toMatch(
			/crap:check-types/,
		);
		expect(output("check-types")).not.toMatch(/crap:check-types/);
		for (const invalid of ["typo", "web*", "%", "web ingestor"]) {
			expect(make("build", `PACKAGE=${invalid}`).status).not.toBe(0);
		}
	},
);

test.each([
	"asset",
	"color-extractor",
	"tags",
	"user",
	"variant-generator",
	"wallpaper",
])(
	"%s integration tests depend on the deployed build they exercise",
	serviceCompositionTests,
	(workspace) => {
		const task = plannedTask("test-integration", workspace, "test:integration");
		expect(task.dependencies).toContain(`@wallpaperdb/${workspace}#build`);
	},
);

test(
	"repository scripts participate in the unit task graph",
	serviceCompositionTests,
	() => {
		const task = plannedTask("test-unit", "scripts", "test:unit");
		expect(task.resolvedTaskDefinition.cache).toBe(false);
		expect(task.dependencies).toContain("@wallpaperdb/vitest-config#build");
	},
);

test.each([
	["variant-generator", "coverage/all/**"],
	["ingestor", "coverage/all/**"],
	["factory", "coverage/all/**"],
	["web", "coverage/all/**"],
	["profile-markdown", "coverage/all/**"],
	["testcontainers", "coverage/all/**"],
	["test-utils", "coverage/all/**"],
	["react-muuri", "coverage/all/**"],
])(
	"%s ordinary tests build the workspace and cache the right report",
	serviceCompositionTests,
	(workspace, report) => {
		const task = plannedTask("test", workspace, "test");
		expect(task.dependencies).toContain(`@wallpaperdb/${workspace}#build`);
		expect(task.resolvedTaskDefinition.outputs).toStrictEqual([report]);
	},
);

test(
	"Biome rule tests build their shared Vitest policy before execution",
	serviceCompositionTests,
	() => {
		const task = plannedTask("test-unit", "biome-test-rules", "test:unit");
		expect(task.dependencies).toContain("@wallpaperdb/vitest-config#build");
	},
);

test.each([
	["test-unit", "test:unit"],
	["test-integration", "test:integration"],
])(
	"Biome rule %s scopes Turbo cache inputs to its own workspace",
	serviceCompositionTests,
	(target, taskName) => {
		const task = plannedTask(target, "biome-test-rules", taskName);
		expect(task.resolvedTaskDefinition.inputs).toStrictEqual([]);
		const inputKeys = Object.keys(task.inputs);
		expect(inputKeys).toContain("test-correctness.json");
		expect(inputKeys).toContain("src/correctness.ts");
		expect(inputKeys.filter((input) => input.startsWith("../"))).toStrictEqual(
			[],
		);
	},
);

test(
	"root lint cache inputs include shared Biome test rules and configuration",
	serviceCompositionTests,
	() => {
		const task = plannedTask("lint", "root", "lint");
		for (const input of [
			"biome.json",
			"packages/biome-test-rules/test-correctness.json",
			"packages/biome-test-rules/src/correctness.ts",
			"packages/biome-test-rules/src/no-type-assertion.ts",
			"packages/biome-test-rules/src/backend-effect-scope.ts",
			"packages/biome-test-rules/src/no-effect-runtime-execution.ts",
			"packages/biome-test-rules/src/require-effect-log-error-cause.ts",
			"packages/biome-test-rules/src/no-plain-error.ts",
			"packages/biome-test-rules/src/ast-helpers.ts",
			"packages/biome-test-rules/src/no-about-blank-problem-type.ts",
			"packages/biome-test-rules/src/no-test-set-timeout.ts",
		]) {
			expect(
				Object.hasOwn(task.inputs, input),
				`${input} must invalidate root lint cache`,
			).toBeTruthy();
		}
	},
);

test.each([
	["asset", "apps/asset"],
	["gateway", "apps/gateway"],
	["ingestor", "apps/ingestor"],
	["factory", "apps/factory"],
	["web-e2e", "apps/web-e2e"],
	["config", "packages/config"],
	["connections", "packages/connections"],
	["factory-adapter-git", "packages/factory-adapter-git"],
	["factory-adapter-github", "packages/factory-adapter-github"],
	["factory-adapter-store", "packages/factory-adapter-store"],
	["factory-adapter-t3", "packages/factory-adapter-t3"],
	["factory-capabilities", "packages/factory-capabilities"],
	["factory-platform", "packages/factory-platform"],
	["factory-test-fixtures", "packages/factory-test-fixtures"],
	["factory-http-contract", "packages/factory-http-contract"],
	["openapi", "packages/openapi"],
	["auth", "packages/auth"],
	["telemetry", "packages/telemetry"],
	["react-muuri", "packages/react-muuri"],
	["crap-typescript-core", "packages/crap-typescript-core"],
])(
	"%s lint cache inputs include root and workspace Biome configuration",
	serviceCompositionTests,
	(workspace, directory) => {
		const task = plannedTask("lint", workspace, "lint");
		const inputs = Object.keys(task.inputs);
		const prefix = directory.startsWith("packages/") ? ".." : "../../packages";
		for (const expected of [
			"../../biome.json",
			`${prefix}/biome-test-rules/test-correctness.json`,
			`${prefix}/biome-test-rules/src/correctness.ts`,
			`${prefix}/biome-test-rules/src/no-type-assertion.ts`,
			`${prefix}/biome-test-rules/src/backend-effect-scope.ts`,
			`${prefix}/biome-test-rules/src/no-effect-runtime-execution.ts`,
			`${prefix}/biome-test-rules/src/require-effect-log-error-cause.ts`,
			`${prefix}/biome-test-rules/src/no-plain-error.ts`,
			`${prefix}/biome-test-rules/src/ast-helpers.ts`,
			`${prefix}/biome-test-rules/src/no-about-blank-problem-type.ts`,
			`${prefix}/biome-test-rules/src/no-test-set-timeout.ts`,
			"biome.json",
		]) {
			expect(
				inputs,
				`${workspace} (${directory}) lint task must track ${expected}`,
			).toContain(expected);
		}
	},
);

test(
	"vitest-config lint cache inputs track root Biome configuration and test-sleep rule without a workspace override",
	serviceCompositionTests,
	() => {
		const inputs = Object.keys(
			plannedTask("lint", "vitest-config", "lint").inputs,
		);
		for (const expected of [
			"../../biome.json",
			"../biome-test-rules/test-correctness.json",
			"../biome-test-rules/src/ast-helpers.ts",
			"../biome-test-rules/src/no-test-set-timeout.ts",
		]) {
			expect(
				inputs,
				`vitest-config lint task must track ${expected}`,
			).toContain(expected);
		}
	},
);

test.each([
	["test", "test"],
	["test-integration", "test:integration"],
])(
	"Ingestor %s builds its own workspace without cross-app build dependencies",
	serviceCompositionTests,
	(target, taskName) => {
		const task = plannedTask(target, "ingestor", taskName);
		expect(task.dependencies).toContain("@wallpaperdb/ingestor#build");
		for (const crossAppBuild of [
			"@wallpaperdb/gateway#build",
			"@wallpaperdb/asset#build",
			"@wallpaperdb/user#build",
			"@wallpaperdb/tags#build",
			"@wallpaperdb/color-extractor#build",
			"@wallpaperdb/variant-generator#build",
		]) {
			expect(task.dependencies).not.toContain(crossAppBuild);
		}
	},
);

test(
	"Ingestor caches retain identity regardless of GITHUB_ACTIONS",
	serviceCompositionTests,
	() => {
		const plans = [undefined, "true"].map((hosted) => {
			const childEnv = { ...env };
			if (hosted === undefined) delete childEnv.GITHUB_ACTIONS;
			else childEnv.GITHUB_ACTIONS = hosted;
			const result = spawnSync(
				"make",
				[
					"--no-print-directory",
					"test",
					"PACKAGE=ingestor",
					"TURBO_FLAGS=build test:integration test:unit --filter=@wallpaperdb/ingestor --dry=json",
				],
				{ encoding: "utf8", env: childEnv },
			);
			expect(result.status, result.stderr).toBe(0);
			return new Map(
				JSON.parse(result.stdout).tasks.map(
					(task: { taskId: string; hash: string }) => [task.taskId, task.hash],
				),
			);
		});
		for (const task of ["test", "test:integration", "test:unit", "build"]) {
			const id = `@wallpaperdb/ingestor#${task}`;
			expect(
				plans[0].has(id) && plans[1].has(id),
				`${id} must be planned`,
			).toBeTruthy();
			expect(plans[0].get(id), `${id} must retain its cache identity`).toBe(
				plans[1].get(id),
			);
		}
	},
);

test(
	"shared tooling is invoked through the scripts workspace",
	serviceCompositionTests,
	() => {
		const scripts = JSON.parse(readFileSync("scripts/package.json", "utf8"));
		expect(scripts.bin["wallpaperdb-check-architecture"]).toBeTruthy();

		for (const app of [
			"ingestor",
			"asset",
			"factory",
			"tags",
			"wallpaper",
			"user",
			"gateway",
			"color-extractor",
			"variant-generator",
		]) {
			const manifest = JSON.parse(
				readFileSync(`apps/${app}/package.json`, "utf8"),
			);
			expect(manifest.devDependencies["@wallpaperdb/scripts"]).toBe(
				"workspace:*",
			);
			expect(manifest.scripts["lint:architecture"]).toMatch(
				/wallpaperdb-check-architecture/,
			);
		}
		expect(
			plannedTask("lint", "gateway", "lint").dependencies.includes(
				"@wallpaperdb/gateway#lint:architecture",
			),
		).toBeTruthy();
		expect(output("crap")).toMatch(/run crap .*--concurrency=1/);
	},
);

test(
	"filtered workspace lint includes root Biome lint",
	serviceCompositionTests,
	() => {
		expect(plannedTask("lint", "scripts", "lint").dependencies).toContain(
			"//#lint",
		);
	},
);

function expectNoGitIgnoredInputs(
	inputs: Record<string, string>,
	taskName: string,
) {
	const ignoredInputs = spawnSync("git", ["check-ignore", "--stdin"], {
		input: Object.keys(inputs).join("\n"),
		encoding: "utf8",
	});
	expect(ignoredInputs.error, ignoredInputs.error?.message).toBe(undefined);
	expect(
		ignoredInputs.status,
		`git check-ignore failed (stderr: ${ignoredInputs.stderr}, ignored: ${ignoredInputs.stdout})`,
	).toBe(1);
	expect(
		ignoredInputs.stdout.trim().split("\n").filter(Boolean),
		`${taskName} inputs must exclude gitignored local, secret, and build files`,
	).toEqual([]);
}

test(
	"make lint and make check plan Markdown link checking beside lint, with maintained doc, lockfile, and checker inputs",
	serviceCompositionTests,
	() => {
		expect(plannedTask("lint", "root", "lint").dependencies).not.toContain(
			"//#lint:markdown",
		);
		for (const target of ["lint", "check"]) {
			const workspaceTasks = plannedTasks(target, "factory-http-contract");
			expect(
				workspaceTasks.map((task: { taskId: string }) => task.taskId),
				`make ${target} must plan //#lint:markdown`,
			).toContain("//#lint:markdown");
			expect(
				workspaceTasks.flatMap(
					(task: { dependencies: string[] }) => task.dependencies,
				),
				`make ${target} must not make any task depend on //#lint:markdown`,
			).not.toContain("//#lint:markdown");
		}
		const markdownTask = plannedTask("lint", "root", "lint:markdown");
		expect(markdownTask.command).toBe("node scripts/check-markdown-links.ts");
		for (const input of [
			"scripts/check-markdown-links.ts",
			"scripts/package.json",
			"pnpm-lock.yaml",
			"skills-lock.json",
			"Makefile",
			"AGENTS.md",
			"README.md",
			"apps/asset/src/authority.ts",
			"apps/factory/OPERATIONS.md",
			"docs/coding-standards/project-organization.md",
			".agents/skills/README.md",
			".agents/skills/wallpaperdb/testing/SKILL.md",
			".github/ISSUE_TEMPLATE/scaffold-new-service.md",
			".github/workflows/ci.yml",
		]) {
			expect(
				Object.hasOwn(markdownTask.inputs, input),
				`${input} must invalidate //#lint:markdown`,
			).toBeTruthy();
		}
		expectNoGitIgnoredInputs(markdownTask.inputs, "//#lint:markdown");
	},
);

test(
	"make lint and make check plan dead-code checking beside lint, with Vitest config build, Knip config, lockfile, and source inputs",
	serviceCompositionTests,
	() => {
		expect(plannedTask("lint", "root", "lint").dependencies).not.toContain(
			"//#lint:dead-code",
		);
		for (const target of ["lint", "check"]) {
			const workspaceTasks = plannedTasks(target, "factory-http-contract");
			expect(
				workspaceTasks.map((task: { taskId: string }) => task.taskId),
				`make ${target} must plan //#lint:dead-code`,
			).toContain("//#lint:dead-code");
			expect(
				workspaceTasks.flatMap(
					(task: { dependencies: string[] }) => task.dependencies,
				),
				`make ${target} must not make any task depend on //#lint:dead-code`,
			).not.toContain("//#lint:dead-code");
		}
		const deadCodeTask = plannedTask("lint", "root", "lint:dead-code");
		expect(deadCodeTask.command).toBe(
			"knip --no-progress --treat-config-hints-as-errors",
		);
		expect(deadCodeTask.dependencies).toContain(
			"@wallpaperdb/vitest-config#build",
		);
		for (const input of [
			"knip.json",
			"package.json",
			"pnpm-lock.yaml",
			"pnpm-workspace.yaml",
			"apps/asset/src/index.mts",
			"apps/web/src/routes/index.tsx",
			"packages/connections/src/index.ts",
			"packages/factory-capabilities/package.json",
			"packages/factory-frontend/src/main.tsx",
			"scripts/check-markdown-links.ts",
		]) {
			expect(
				Object.hasOwn(deadCodeTask.inputs, input),
				`${input} must invalidate //#lint:dead-code`,
			).toBeTruthy();
		}
		expectNoGitIgnoredInputs(deadCodeTask.inputs, "//#lint:dead-code");
	},
);

test(
	"local infrastructure owns its stream setup test",
	serviceCompositionTests,
	() => {
		const task = plannedTask("test-unit", "infra-local", "test:unit");
		expect(task.dependencies).toContain("@wallpaperdb/vitest-config#build");
		const manifest = JSON.parse(readFileSync("infra/package.json", "utf8"));
		expect(manifest.scripts["test:unit"]).toBeTruthy();
		expect(
			Object.hasOwn(task.inputs, "nats/init/setup-streams.sh"),
		).toBeTruthy();
	},
);

test(
	"specialized test shortcuts are absent from the Make interface",
	serviceCompositionTests,
	() => {
		const source = readFileSync("Makefile", "utf8");
		for (const name of [
			"test-make",
			"ci-runner-test",
			"worktree-env-test",
			"nats-stream-setup-test",
			"storage-test",
			"storage-infra-test",
			"sandcastle-test",
			"sandcastle-check-types",
		]) {
			expect(source).not.toMatch(new RegExp(`^${name}:`, "m"));
		}
	},
);

test.each([
	["test-unit", "unit"],
	["test-integration", "integration"],
] as const)(
	"web %s splits Node and Playwright browser runs into independent cached Turbo tasks",
	serviceCompositionTests,
	(target, tier) => {
		const tasks = plannedTasks(target, "web");
		const byId = new Map<string, (typeof tasks)[number]>(
			tasks.map((task: { taskId: string }) => [task.taskId, task]),
		);
		const parent = byId.get(`@wallpaperdb/web#test:${tier}`);
		expect(parent, `web must plan test:${tier}`).toBeTruthy();
		expect(parent.dependencies).toEqual(
			expect.arrayContaining([
				`@wallpaperdb/web#test:${tier}:node`,
				`@wallpaperdb/web#test:${tier}:browser`,
			]),
		);
		expect(parent.resolvedTaskDefinition.outputs).toStrictEqual([]);

		const nodeTask = byId.get(`@wallpaperdb/web#test:${tier}:node`);
		const browserTask = byId.get(`@wallpaperdb/web#test:${tier}:browser`);
		expect(nodeTask).toBeTruthy();
		expect(browserTask).toBeTruthy();
		expect(nodeTask.command).toBe(
			`vitest run --tags-filter=boundary/${tier} --coverage.reportsDirectory=coverage/${tier}/node`,
		);
		expect(browserTask.command).toBe(
			`vitest run --config vitest.browser.config.ts --tags-filter=boundary/${tier} --coverage.reportsDirectory=coverage/${tier}/browser`,
		);
		expect(nodeTask.command).not.toContain("&&");
		expect(browserTask.command).not.toContain("&&");
		expect(nodeTask.resolvedTaskDefinition.cache).toBe(true);
		expect(browserTask.resolvedTaskDefinition.cache).toBe(true);
		expect(nodeTask.dependencies).toContain(
			"@wallpaperdb/profile-markdown#build",
		);
		expect(browserTask.dependencies).toContain(
			"@wallpaperdb/profile-markdown#build",
		);
		expect(nodeTask.resolvedTaskDefinition.outputs).toStrictEqual([
			`coverage/${tier}/node/**`,
		]);
		expect(browserTask.resolvedTaskDefinition.outputs).toStrictEqual([
			`coverage/${tier}/browser/**`,
		]);

		expect(
			Object.hasOwn(nodeTask.inputs, "vitest.config.ts"),
			`node ${tier} must hash vitest.config.ts`,
		).toBeTruthy();
		expect(
			Object.hasOwn(nodeTask.inputs, "vitest.browser.config.ts"),
			`node ${tier} must not hash vitest.browser.config.ts`,
		).toBeFalsy();
		expect(
			Object.hasOwn(nodeTask.inputs, "test/browser/picture-processing.spec.ts"),
			`node ${tier} must not hash browser specs`,
		).toBeFalsy();

		for (const input of [
			"test/browser/picture-processing.spec.ts",
			"vitest.browser.config.ts",
			"../web-e2e/fixtures/profile-small.png",
			"../web-e2e/fixtures/profile-transparent-p3.png",
		]) {
			expect(
				Object.hasOwn(browserTask.inputs, input),
				`${input} must invalidate browser ${tier} contracts`,
			).toBeTruthy();
		}
		expect(
			Object.hasOwn(browserTask.inputs, "vitest.config.ts"),
			`browser ${tier} must not hash vitest.config.ts`,
		).toBeFalsy();
		expect(
			Object.hasOwn(browserTask.inputs, "test/environment.test.ts"),
			`browser ${tier} must not hash node test files`,
		).toBeFalsy();
	},
);

test.each([
	["test-unit", "unit"],
	["test-integration", "integration"],
] as const)(
	"factory and factory-frontend %s run as independent cached Turbo tasks",
	serviceCompositionTests,
	(target, tier) => {
		const backendTask = plannedTask(target, "factory", `test:${tier}`);
		const frontendTask = plannedTask(
			target,
			"factory-frontend",
			`test:${tier}`,
		);
		expect(backendTask.command).toBe(
			`vitest run --tags-filter=boundary/${tier} --coverage.reportsDirectory=coverage/${tier}`,
		);
		expect(frontendTask.command).toBe(
			`vitest run --tags-filter=boundary/${tier} --coverage.reportsDirectory=coverage/${tier}`,
		);
		expect(backendTask.command).not.toContain("&&");
		expect(frontendTask.command).not.toContain("&&");
		expect(backendTask.resolvedTaskDefinition.cache).toBe(true);
		expect(frontendTask.resolvedTaskDefinition.cache).toBe(true);
		expect(backendTask.dependencies).toContain("@wallpaperdb/factory#build");
		expect(frontendTask.dependencies).toContain(
			"@wallpaperdb/factory-frontend#build",
		);
		expect(frontendTask.dependencies).not.toContain(
			"@wallpaperdb/factory#build",
		);
		expect(backendTask.resolvedTaskDefinition.outputs).toStrictEqual([
			`coverage/${tier}/**`,
		]);
		expect(frontendTask.resolvedTaskDefinition.outputs).toStrictEqual([
			`coverage/${tier}/**`,
		]);

		expect(
			Object.hasOwn(backendTask.inputs, "vitest.config.ts"),
			`factory ${tier} must hash vitest.config.ts`,
		).toBeTruthy();
		expect(
			Object.hasOwn(frontendTask.inputs, "vitest.config.ts"),
			`factory-frontend ${tier} must hash vitest.config.ts`,
		).toBeTruthy();
	},
);

test(
	"test tiers preserve sequential container execution",
	serviceCompositionTests,
	() => {
		for (const tier of ["integration", "e2e"]) {
			expect(
				output(`test-${tier}`, "PACKAGE=test-utils", "GITHUB_ACTIONS=true"),
			).toMatch(/--concurrency=1/);
		}
	},
);

test(
	"E2E task graphs retain shared infrastructure and product/operations browser journeys",
	serviceCompositionTests,
	() => {
		for (const [filter, expected] of [
			[
				"",
				[
					"@wallpaperdb/factory",
					"@wallpaperdb/test-utils",
					"@wallpaperdb/testcontainers",
					"@wallpaperdb/web-e2e",
				],
			],
			[
				"--filter=!@wallpaperdb/web-e2e",
				[
					"@wallpaperdb/factory",
					"@wallpaperdb/test-utils",
					"@wallpaperdb/testcontainers",
				],
			],
		]) {
			const result = spawnSync(
				"make",
				[
					"--no-print-directory",
					"test-e2e",
					`TURBO_FLAGS=${filter} --dry=json`,
				],
				{ encoding: "utf8", env },
			);
			expect(result.status, result.stderr).toBe(0);
			const tasks = JSON.parse(result.stdout).tasks.filter(
				(task: { task: string; command: string }) =>
					task.task === "test:e2e" && task.command !== "<NONEXISTENT>",
			);
			expect(
				tasks.map((task: { package: string }) => task.package).sort(),
			).toStrictEqual(expected);
		}
	},
);

test(
	"browser E2E always executes against the current deployed environment",
	serviceCompositionTests,
	() => {
		const task = plannedTask("test-e2e", "web-e2e", "test:e2e");
		expect(
			task.resolvedTaskDefinition.cache,
			"source hashes cannot prove that the deployed application, infrastructure, and credentials are unchanged",
		).toBe(false);
		const webE2eTurbo = JSON.parse(
			readFileSync("apps/web-e2e/turbo.json", "utf8"),
		);
		expect(webE2eTurbo.tasks["test:e2e"].cache).toBe(false);
		const rootTurbo = JSON.parse(readFileSync("turbo.json", "utf8"));
		expect(rootTurbo.tasks["test:e2e"].cache).toBe(false);
	},
);

test.each([
	{
		workspace: "testcontainers",
		expectedDependencies: ["@wallpaperdb/testcontainers#build"],
		expectedInputs: [
			"src/containers/nats.ts",
			"test/nats-container.test.ts",
			"test/fixtures/start-container.ts",
		],
		excludedInputs: ["README.md"],
		expectedOutputs: ["coverage/all/**"],
	},
	{
		workspace: "test-utils",
		expectedDependencies: [
			"@wallpaperdb/test-utils#build",
			"@wallpaperdb/testcontainers#build",
		],
		expectedInputs: [
			"src/builders/PostgresTesterBuilder.ts",
			"tests/postgres.test.ts",
		],
		excludedInputs: ["README.md"],
		expectedOutputs: ["coverage/all/**"],
	},
	{
		workspace: "factory",
		expectedDependencies: [
			"@wallpaperdb/factory#build",
			"@wallpaperdb/telemetry#build",
		],
		expectedInputs: ["src/composition/index.ts", "test/operations.test.ts"],
		excludedInputs: ["README.md", "GLOSSARY.md", "OPERATIONS.md"],
		expectedOutputs: [],
	},
])(
	"$workspace hermetic E2E suite enables Turbo caching with accurate inputs, outputs, and build dependencies",
	serviceCompositionTests,
	({
		workspace,
		expectedDependencies,
		expectedInputs,
		excludedInputs,
		expectedOutputs,
	}) => {
		const task = plannedTask("test-e2e", workspace, "test:e2e");
		expect(task.resolvedTaskDefinition.cache).toBe(true);
		expect(task.resolvedTaskDefinition.dependsOn).toEqual(
			expect.arrayContaining(["build", "^build"]),
		);
		expect(task.dependencies).toEqual(
			expect.arrayContaining(expectedDependencies),
		);
		expect(task.resolvedTaskDefinition.outputs).toStrictEqual(expectedOutputs);
		for (const input of expectedInputs) {
			expect(
				Object.hasOwn(task.inputs, input),
				`${input} must invalidate @wallpaperdb/${workspace}#test:e2e`,
			).toBe(true);
		}
		for (const excluded of excludedInputs) {
			expect(
				Object.hasOwn(task.inputs, excluded),
				`${excluded} must not invalidate @wallpaperdb/${workspace}#test:e2e`,
			).toBe(false);
		}
	},
);

test(
	"factory E2E cache key distinguishes demo video recording runs",
	serviceCompositionTests,
	() => {
		const hashes = [undefined, "/tmp/factory-demo-output"].map((demoDir) => {
			const childEnv = { ...env };
			if (demoDir === undefined) delete childEnv.FACTORY_DEMO_DIRECTORY;
			else childEnv.FACTORY_DEMO_DIRECTORY = demoDir;
			const result = spawnSync(
				"make",
				[
					"--no-print-directory",
					"test-e2e",
					"PACKAGE=factory",
					"TURBO_FLAGS=--filter=@wallpaperdb/factory --dry=json",
				],
				{ encoding: "utf8", env: childEnv },
			);
			expect(result.status, result.stderr).toBe(0);
			const task = JSON.parse(result.stdout).tasks.find(
				(entry: { taskId: string }) =>
					entry.taskId === "@wallpaperdb/factory#test:e2e",
			);
			expect(task).toBeTruthy();
			return task.hash;
		});
		expect(hashes[0]).not.toBe(hashes[1]);
	},
);

test(
	"E2E workflow enables Vercel Remote Cache for container E2E while keeping browser E2E uncached",
	serviceCompositionTests,
	() => {
		const source = readFileSync(".github/workflows/e2e.yml", "utf8");
		const jobs = Object.fromEntries(
			source
				.split(/^ {2}(?=[\w-]+:\n)/m)
				.slice(1)
				.map((block) => [block.slice(0, block.indexOf(":")), block]),
		);
		expect(jobs.e2e).toBeTruthy();
		expect(jobs.container_e2e).toBeTruthy();

		expect(jobs.e2e).toMatch(/TURBO_TOKEN:\s*''/);
		expect(jobs.e2e).toMatch(/TURBO_TEAM:\s*''/);
		expect(jobs.e2e).toMatch(/turbo-cache-override-step:/);

		expect(jobs.container_e2e).not.toMatch(/TURBO_TOKEN:\s*''/);
		expect(jobs.container_e2e).not.toMatch(/TURBO_TEAM:\s*''/);
		expect(jobs.container_e2e).not.toMatch(/turbo-cache-override-step:/);
	},
);

test(
	"test task graphs do not build production images",
	serviceCompositionTests,
	() => {
		for (const target of ["test", "test-e2e"]) {
			const result = spawnSync(
				"make",
				["--no-print-directory", target, "TURBO_FLAGS=--dry=json"],
				{ encoding: "utf8", env },
			);
			expect(result.status, result.stderr).toBe(0);
			const tasks = JSON.parse(result.stdout).tasks;
			expect(
				tasks
					.filter((task: { task: string }) => task.task === "build:docker")
					.map((task: { taskId: string }) => task.taskId),
			).toStrictEqual([]);
		}
	},
);

for (const [target, taskName] of [
	["test", "test"],
	["test-unit", "test:unit"],
	["test-integration", "test:integration"],
]) {
	test(
		`${target} prepares compiled coverage controls and caches @wallpaperdb/coverage-tools`,
		serviceCompositionTests,
		() => {
			const task = plannedTask(target, "coverage-tools", taskName);
			expect(task.dependencies).toContain(
				"@wallpaperdb/coverage-tools#build:tools",
			);
			expect(task.dependencies).not.toContain("@wallpaperdb/scripts#build");
			expect(task.resolvedTaskDefinition.cache).toBe(true);
		},
	);
}

for (const [target, taskName] of [
	["coverage", "coverage"],
	["crap", "crap"],
	["check-crap", "check-crap"],
]) {
	test(
		`${target} caches @wallpaperdb/coverage-tools`,
		serviceCompositionTests,
		() => {
			const task = plannedTask(target, "coverage-tools", taskName);
			expect(task.resolvedTaskDefinition.cache).toBe(true);
		},
	);
}

test(
	"root crap:validate caches with narrow manifest inputs",
	serviceCompositionTests,
	() => {
		const result = spawnSync(
			"make",
			[
				"--no-print-directory",
				"coverage-tasks",
				"COVERAGE_TASK=crap:validate",
				"COVERAGE_FILTERS=--filter=// --dry=json",
			],
			{ encoding: "utf8", env },
		);
		expect(result.status, result.stderr).toBe(0);
		const task = JSON.parse(result.stdout).tasks.find(
			(entry: { taskId: string }) => entry.taskId === "//#crap:validate",
		);
		expect(task).toBeDefined();
		expect(task.resolvedTaskDefinition.cache).toBe(true);
		expect(task.resolvedTaskDefinition.outputs).toEqual([]);
		expect(Object.keys(task.inputs).sort()).toEqual([
			"package.json",
			"pnpm-lock.yaml",
			"pnpm-workspace.yaml",
			"turbo.json",
		]);
	},
);

test(
	"typecheck cache inputs include test files compiled by the workspace",
	serviceCompositionTests,
	() => {
		const task = plannedTask("check-types", "asset", "check-types");
		const tsconfig = JSON.parse(
			readFileSync("apps/asset/tsconfig.json", "utf8"),
		);
		expect(tsconfig.include.includes("test/**/*")).toBeTruthy();
		expect(
			Object.hasOwn(task.inputs, "test/catalog-postgres.test.ts"),
			"test-only TypeScript errors must invalidate a cached successful typecheck",
		).toBeTruthy();
	},
);

test(
	"Gateway coverage builds the coverage tool outside the Gateway build graph",
	serviceCompositionTests,
	() => {
		const build = plannedTasks("build", "gateway");
		expect(build.map((task: { taskId: string }) => task.taskId)).not.toContain(
			"@wallpaperdb/coverage-tools#build:tools",
		);
		const transit = build.find(
			(task: { taskId: string }) =>
				task.taskId === "@wallpaperdb/coverage-tools#build",
		);
		expect(Object.keys(transit.inputs).sort()).toEqual([
			"package.json",
			"turbo.jsonc",
		]);
		expect(transit.dependencies).toEqual([]);
		const task = plannedTask("coverage", "gateway", "coverage");
		expect(task.dependencies).toContain(
			"@wallpaperdb/coverage-tools#build:tools",
		);
	},
);

test(
	"the root manifest does not declare the coverage CLI as a dependency",
	functionalDetailTests,
	() => {
		const root = JSON.parse(readFileSync("package.json", "utf8"));
		expect(root.devDependencies).not.toHaveProperty(
			"@wallpaperdb/coverage-tools",
		);
	},
);

test(
	"root workspace checks use the shared Turbo commands",
	serviceCompositionTests,
	() => {
		expect(output("test-integration", "PACKAGE=root")).toMatch(
			/run test:integration .*--filter=\/\/.*--concurrency=1/,
		);
		expect(output("check-types", "PACKAGE=root")).toMatch(
			/run check-types .*--filter=\/\//,
		);
		const ci = output("ci");
		expect(ci).not.toMatch(/test-crap|crap-check-types|crap:check-types/);
	},
);

test(
	"CRAP commands select workspace Turbo tasks",
	serviceCompositionTests,
	() => {
		for (const target of ["crap", "check-crap"]) {
			expect(output(target, "PACKAGE=ingestor")).toMatch(
				new RegExp(`run ${target} --filter=@wallpaperdb/ingestor`),
			);
			expect(output(target)).toMatch(
				new RegExp(`run ${target} .*--concurrency=1`),
			);
		}
	},
);

test(
	"focused tests select one workspace and serialize builds and tests",
	serviceCompositionTests,
	() => {
		expect(make("test-focused").status).not.toBe(0);
		for (const [workspace, file] of [
			["web", "test/components/profile/public-profile-page.dom.test"],
			["gateway", "test/catalogue.test"],
		]) {
			const focused = output(
				"test-focused",
				`PACKAGE=${workspace}`,
				`ARGS=${file}`,
			);
			expect(
				focused.includes(
					`run build --filter="@wallpaperdb/${workspace}..." --concurrency=1`,
				),
			).toBeTruthy();
			expect(
				focused.includes(
					`pnpm --filter @wallpaperdb/${workspace} --fail-if-no-match exec vitest run --maxWorkers=1 --no-file-parallelism ${file}`,
				),
			).toBeTruthy();
			expect(
				focused,
				"the shared command must support gateway Vitest 5",
			).not.toMatch(/--minWorkers/);
		}
		expect(output("test-focused", "PACKAGE=root")).toMatch(
			/pnpm --workspace-root exec vitest run/,
		);
		expect(output("test-focused", "PACKAGE=coverage-tools")).toContain(
			'run build:tools --filter="@wallpaperdb/coverage-tools..." --concurrency=1',
		);
	},
);

test(
	"dev defaults to Compose and scopes workspace dev through Turbo",
	serviceCompositionTests,
	() => {
		expect(output("dev")).toMatch(/docker compose .* watch/);
		expect(output("dev", "PACKAGE=web")).toMatch(
			/run dev .*--filter=@wallpaperdb\/web/,
		);
	},
);

test(
	"stop tears down apps before infrastructure for the selected Compose project",
	serviceCompositionTests,
	() => {
		const commands = output("stop", "COMPOSE_PROJECT_NAME=isolated");
		const apps = commands.indexOf(
			"docker compose -p isolated -f infra/docker-compose.apps.yml --profile '*' down",
		);
		const infra = commands.indexOf(
			"docker compose -p isolated -f infra/docker-compose.yml --profile '*' down",
		);
		expect(apps >= 0, "stop must tear down the app stack").toBeTruthy();
		expect(
			infra > apps,
			"stop must tear down infrastructure after apps",
		).toBeTruthy();
	},
);

test(
	"database and Compose commands use explicit selectors",
	serviceCompositionTests,
	() => {
		expect(output("psql")).toMatch(/psql -U wallpaperdb\s/);
		expect(output("psql", "DB=asset")).toMatch(/-d wallpaperdb_media/);
		expect(
			output("apps-start", "SERVICE=ingestor", "COMPOSE_PROJECT_NAME=isolated"),
		).toMatch(/-p isolated .*up -d --build ingestor/);
		expect(output("apps-stop", "SERVICE=ingestor")).toMatch(/stop ingestor/);
		expect(output("apps-stop", "SERVICE=ingestor")).not.toMatch(/ down/);
		expect(output("apps-stop", "SERVICE=tags")).toMatch(/stop tags/);
		expect(output("apps-stop")).toMatch(/--profile '\*' down/);
		expect(output("apps-stop")).toMatch(/ down/);
	},
);

test(
	"admin infrastructure has an explicit Make path and participates in teardown",
	serviceCompositionTests,
	() => {
		expect(output("infra-start-admin")).toMatch(/--profile admin up -d/);
		expect(output("infra-start")).not.toMatch(/--profile admin/);
		for (const target of ["infra-stop", "infra-reset", "infra-logs"]) {
			expect(output(target)).toMatch(/--profile '\*'/);
		}
	},
);

test(
	"one-off scripts require a package and script",
	serviceCompositionTests,
	() => {
		expect(make("run").status).not.toBe(0);
		expect(make("run", "PACKAGE=web").status).not.toBe(0);
		expect(output("run", "PACKAGE=web", "SCRIPT=preview")).toMatch(
			/pnpm --filter @wallpaperdb\/web --fail-if-no-match run preview/,
		);
	},
);

test(
	"CI runs formatting checks alongside build, lint, and type checks before coverage",
	serviceCompositionTests,
	() => {
		const ci = output("ci", "FORCE=1");
		const turboRuns = ci
			.split("\n")
			.filter((line) => line.includes("/.bin/turbo"));
		expect(turboRuns).toHaveLength(2);
		expect(turboRuns[0]).toMatch(/run build lint check-types format:check /);
		expect(turboRuns[1]).toMatch(/run coverage --filter=\/\//);
		expect(ci).toMatch(/run coverage --filter=\/\/ --force/);
		expect(ci).not.toMatch(/run coverage --filter=@wallpaperdb/);
		expect(ci).toMatch(/run build lint check-types .*--force/);
		expect(ci).not.toMatch(/run test:e2e/);
		expect(ci).toMatch(/run build lint check-types .*--concurrency=4/);
		expect(output("ci", "CI_CONCURRENCY=1")).toMatch(
			/run build lint check-types .*--concurrency=1/,
		);
		const scopedCi = output("ci", "PACKAGE=web");
		expect(scopedCi).not.toMatch(
			/run (build lint check-types format:check|test:e2e)[^\n]*--filter=/,
		);
		expect(scopedCi).not.toMatch(
			/run build --filter=@wallpaperdb\/vitest-config/,
		);
		expect(output("check-types", "FORCE=1")).toMatch(
			/run check-types .*--force/,
		);
	},
);

test.each([
	["build"],
	["test"],
	["test-unit"],
	["test-integration"],
	["test-mutation"],
	["test-e2e"],
	["test-focused", "PACKAGE=web"],
	["lint"],
	["lint-fix"],
	["format"],
	["check-types"],
	["check"],
	["coverage"],
	["coverage-tasks"],
])(
	"%s shows only failed task logs unless COMPACT_OUTPUT=0",
	serviceCompositionTests,
	(target, ...selectors) => {
		const turboRuns = (...args: string[]) =>
			output(target, ...selectors, ...args)
				.split("\n")
				.filter((line) => line.includes("/.bin/turbo"));
		const outputLogs = (...args: string[]) => {
			const runs = turboRuns(...args);
			expect(runs).not.toHaveLength(0);
			return runs.map((line) =>
				[...line.matchAll(/ --output-logs=(\S+)/g)].map(([, mode]) => mode),
			);
		};
		for (const modes of outputLogs()) expect(modes).toEqual(["errors-only"]);
		for (const modes of outputLogs("COMPACT_OUTPUT=0")) {
			expect(modes).toEqual(["full"]);
		}
	},
);

test(
	"focused tests use Vitest's terse agent reporting unless COMPACT_OUTPUT=0",
	serviceCompositionTests,
	() => {
		const vitest = (...args: string[]) =>
			output("test-focused", "PACKAGE=web", ...args)
				.split("\n")
				.find((line) => line.includes("vitest run"));
		expect(vitest()).toMatch(/^AI_AGENT="\$\{AI_AGENT:-make\}" pnpm /);
		expect(vitest()).not.toMatch(/--reporter/);
		expect(vitest("COMPACT_OUTPUT=0")).toMatch(/^pnpm /);
	},
);

test(
	"CI task logs follow COMPACT_OUTPUT unless CI_OUTPUT_LOGS is explicit",
	serviceCompositionTests,
	() => {
		const ciLogs = (...args: string[]) =>
			[...output("ci", ...args).matchAll(/--output-logs="([^"]*)"/g)].map(
				([, mode]) => mode,
			);
		expect(ciLogs()).toEqual(["errors-only", "errors-only"]);
		expect(ciLogs("COMPACT_OUTPUT=0")).toEqual(["full", "full"]);
		expect(ciLogs("CI_OUTPUT_LOGS=new-only")).toEqual(["new-only", "new-only"]);
		expect(ciLogs("COMPACT_OUTPUT=0", "CI_OUTPUT_LOGS=errors-only")).toEqual([
			"errors-only",
			"errors-only",
		]);
	},
);

test(
	"Turbo update notices are hidden unless COMPACT_OUTPUT=0",
	serviceCompositionTests,
	() => {
		const notifier = (...args: string[]) => {
			const result = spawnSync(
				"make",
				[
					"--no-print-directory",
					"--eval",
					"print-notifier: ; @printf '%s' \"$$TURBO_NO_UPDATE_NOTIFIER\"",
					"print-notifier",
					...args,
				],
				{ encoding: "utf8", env },
			);
			expect(result.status, result.stderr).toBe(0);
			return result.stdout;
		};
		expect(notifier()).toBe("1");
		expect(notifier("COMPACT_OUTPUT=0")).toBe("");
	},
);

test("help explains how to restore full logs", serviceCompositionTests, () => {
	const help = spawnSync("make", ["--no-print-directory", "help"], {
		encoding: "utf8",
		env,
	});
	expect(help.status, help.stderr).toBe(0);
	expect(help.stdout).toMatch(/COMPACT_OUTPUT=0/);
	expect(help.stdout).not.toMatch(/CI_OUTPUT_LOGS/);
});

test(
	"default goal is help, even with worktree configuration",
	serviceCompositionTests,
	() => {
		const result = spawnSync("make", ["--no-print-directory"], {
			encoding: "utf8",
			env,
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/PACKAGE=web/);
		expect(result.stdout).not.toMatch(/ingestor-build/);
	},
);

test(
	"all public targets are documented, phony, and advertised",
	serviceCompositionTests,
	() => {
		const source = readFileSync("Makefile", "utf8");
		const targets = [...source.matchAll(/^([a-z][a-z0-9-]*):.*$/gm)];
		const declaration = source.replace(/\\\n/g, " ").match(/^\.PHONY: (.*)$/m);
		assert.ok(declaration, "Expected the Makefile .PHONY declaration");
		const phony = declaration[1].split(/\s+/);
		const help = spawnSync("make", ["--no-print-directory", "help"], {
			encoding: "utf8",
			env,
		});
		expect(help.status, help.stderr).toBe(0);
		for (const [line, name] of targets) {
			expect(line, `${name} needs a help description`).toMatch(/## /);
			expect(phony.includes(name), `${name} must be phony`).toBeTruthy();
			expect(help.stdout).toMatch(new RegExp(`^  ${name}\\s`, "m"));
		}
	},
);

test(
	"CRAP checks use the repository limit unless a threshold is supplied",
	serviceCompositionTests,
	() => {
		const exported = (overrides: NodeJS.ProcessEnv, ...args: string[]) => {
			const result = spawnSync(
				"make",
				[
					"--no-print-directory",
					"--eval",
					"print-crap-threshold: ; @printf '%s' \"$$CRAP_THRESHOLD\"",
					"print-crap-threshold",
					...args,
				],
				{ encoding: "utf8", env: { ...env, ...overrides } },
			);
			expect(result.status, result.stderr).toBe(0);
			return result.stdout;
		};
		expect(exported({})).toBe("12");
		expect(exported({}, "CRAP_THRESHOLD=8")).toBe("8");
		expect(exported({ CRAP_THRESHOLD: "7" })).toBe("7");
	},
);

test(
	"normal check-crap reaches threshold validation through the coverage-tools runner",
	serviceCompositionTests,
	() => {
		const result = spawnSync(
			"make",
			[
				"--no-print-directory",
				"check-crap",
				"PACKAGE=user",
				"CRAP_THRESHOLD=invalid",
			],
			{ encoding: "utf8", env },
		);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("Usage: make check-crap");
	},
);

function formatCheckFixture(t: TestContext & object) {
	const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-format-cache-"));
	t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	copyFileSync("turbo.json", join(directory, "turbo.json"));
	writeFileSync(join(directory, ".gitignore"), ".turbo\n");
	writeFileSync(
		join(directory, "pnpm-workspace.yaml"),
		"packages:\n  - packages/*\n",
	);
	writeFileSync(
		join(directory, "pnpm-lock.yaml"),
		"lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies: {}\n",
	);
	writeFileSync(
		join(directory, "biome.json"),
		JSON.stringify({
			formatter: { indentStyle: "tab" },
		}),
	);
	writeFileSync(
		join(directory, "package.json"),
		JSON.stringify({
			name: "@wallpaperdb/root",
			private: true,
			packageManager: "pnpm@10.18.3",
			scripts: {
				format:
					"biome format --write test/integration/*.ts vitest*.ts tsconfig.tooling.json",
				"format:check":
					"biome format test/integration/*.ts vitest*.ts tsconfig.tooling.json",
			},
		}),
	);
	writeFileSync(
		join(directory, "tsconfig.tooling.json"),
		'{\n\t"files": []\n}\n',
	);
	writeFileSync(join(directory, "vitest.config.ts"), "export default {};\n");
	mkdirSync(join(directory, "test/integration"), { recursive: true });
	writeFileSync(
		join(directory, "test/integration/sample.ts"),
		"export const sample = 1;\n",
	);
	for (const pkg of ["alpha", "beta"]) {
		const pkgDir = join(directory, "packages", pkg);
		mkdirSync(join(pkgDir, "src"), { recursive: true });
		writeFileSync(
			join(pkgDir, "package.json"),
			`${JSON.stringify(
				{
					name: `@wallpaperdb/${pkg}`,
					private: true,
					scripts: {
						format: "biome format --write .",
						"format:check": "biome format .",
					},
				},
				null,
				"\t",
			)}\n`,
		);
		writeFileSync(
			join(pkgDir, "src/index.ts"),
			`export const ${pkg} = "${pkg}";\n`,
		);
	}
	return directory;
}

function runFixtureTurbo(directory: string, ...args: string[]) {
	const binDir = join(process.cwd(), "node_modules/.bin");
	return spawnSync(join(binDir, "turbo"), args, {
		cwd: directory,
		encoding: "utf8",
		env: isolatedTurboEnvironment(env, {
			PATH: `${binDir}:${env.PATH ?? ""}`,
		}),
	});
}

test(
	"format:check tasks are cacheable with explicit inputs while mutating format tasks stay uncached",
	serviceCompositionTests,
	() => {
		const plan = (workspace: string) => {
			const packageName =
				workspace === "root" ? "//" : `@wallpaperdb/${workspace}`;
			const result = spawnSync(
				"make",
				[
					"--no-print-directory",
					"format",
					`PACKAGE=${workspace}`,
					`TURBO_FLAGS=format:check --filter=${packageName} --dry=json`,
				],
				{ encoding: "utf8", env },
			);
			expect(result.status, result.stderr).toBe(0);
			return JSON.parse(result.stdout).tasks as Array<{
				taskId: string;
				dependencies: string[];
				inputs: Record<string, string>;
				resolvedTaskDefinition: { cache: boolean; outputs: string[] };
			}>;
		};

		const expectFormatPair = (workspace: string) => {
			const packageName =
				workspace === "root" ? "//" : `@wallpaperdb/${workspace}`;
			const tasks = plan(workspace);
			const formatCheck = tasks.find(
				(task) => task.taskId === `${packageName}#format:check`,
			);
			const format = tasks.find(
				(task) => task.taskId === `${packageName}#format`,
			);
			assert.ok(formatCheck, `${workspace} must plan format:check`);
			assert.ok(format, `${workspace} must plan format`);
			expect(formatCheck.resolvedTaskDefinition.cache).toBe(true);
			expect(formatCheck.resolvedTaskDefinition.outputs).toStrictEqual([]);
			expect(formatCheck.dependencies).toStrictEqual([]);
			expect(format.resolvedTaskDefinition.cache).toBe(false);
			return formatCheck;
		};

		const rootFormatCheck = expectFormatPair("root");
		for (const input of [
			"biome.json",
			"package.json",
			"tsconfig.tooling.json",
			"vitest.config.ts",
			"vitest.integration.config.ts",
		]) {
			expect(
				Object.hasOwn(rootFormatCheck.inputs, input),
				`${input} must invalidate //#format:check`,
			).toBeTruthy();
		}
		expect(
			Object.keys(rootFormatCheck.inputs).some(
				(input) =>
					input.startsWith("test/integration/") && input.endsWith(".ts"),
			),
			"test/integration/*.ts must invalidate //#format:check",
		).toBeTruthy();

		for (const [workspace, rootBiomeInput] of [
			["web", "../../biome.json"],
			["istanbul-lib-coverage", "../../biome.json"],
			["scripts", "../biome.json"],
		] as const) {
			const formatCheck = expectFormatPair(workspace);
			expect(
				Object.hasOwn(formatCheck.inputs, rootBiomeInput),
				`root biome.json (${rootBiomeInput}) must invalidate ${workspace}#format:check`,
			).toBeTruthy();
		}
	},
);

test(
	"format:check cache hashes isolate workspace edits and invalidate on root biome.json edits",
	serviceCompositionTests,
	(t) => {
		const directory = formatCheckFixture(t);
		const hashes = () => {
			const result = runFixtureTurbo(
				directory,
				"run",
				"format:check",
				"--dry=json",
			);
			expect(result.status, result.stderr).toBe(0);
			const tasks = JSON.parse(result.stdout).tasks as Array<{
				taskId: string;
				hash: string;
			}>;
			return new Map(tasks.map((task) => [task.taskId, task.hash]));
		};

		const initial = hashes();
		for (const taskId of [
			"//#format:check",
			"@wallpaperdb/alpha#format:check",
			"@wallpaperdb/beta#format:check",
		]) {
			expect(initial.has(taskId), `${taskId} must be planned`).toBeTruthy();
		}

		writeFileSync(
			join(directory, "packages/alpha/src/index.ts"),
			'export const alpha = "updated";\n',
		);
		const afterAlphaEdit = hashes();
		expect(afterAlphaEdit.get("@wallpaperdb/alpha#format:check")).not.toBe(
			initial.get("@wallpaperdb/alpha#format:check"),
		);
		expect(afterAlphaEdit.get("@wallpaperdb/beta#format:check")).toBe(
			initial.get("@wallpaperdb/beta#format:check"),
		);
		expect(afterAlphaEdit.get("//#format:check")).toBe(
			initial.get("//#format:check"),
		);

		writeFileSync(
			join(directory, "biome.json"),
			JSON.stringify({
				formatter: { indentStyle: "space", indentWidth: 2 },
			}),
		);
		const afterBiomeEdit = hashes();
		expect(afterBiomeEdit.get("@wallpaperdb/alpha#format:check")).not.toBe(
			afterAlphaEdit.get("@wallpaperdb/alpha#format:check"),
		);
		expect(afterBiomeEdit.get("@wallpaperdb/beta#format:check")).not.toBe(
			afterAlphaEdit.get("@wallpaperdb/beta#format:check"),
		);
		expect(afterBiomeEdit.get("//#format:check")).not.toBe(
			afterAlphaEdit.get("//#format:check"),
		);
	},
);

test(
	"format:check hits cache when unchanged, fails on misformatted files, and re-caches after restore",
	serviceCompositionTests,
	(t) => {
		const directory = formatCheckFixture(t);

		const first = runFixtureTurbo(directory, "run", "format:check");
		expect(first.status, first.stdout + first.stderr).toBe(0);
		expect(first.stdout).toContain("0 cached, 3 total");

		const second = runFixtureTurbo(directory, "run", "format:check");
		expect(second.status, second.stdout + second.stderr).toBe(0);
		expect(second.stdout).toContain("3 cached, 3 total");

		const alphaFile = join(directory, "packages/alpha/src/index.ts");
		const originalAlpha = readFileSync(alphaFile, "utf8");
		writeFileSync(alphaFile, 'export const alpha="misformatted"\n');
		const failed = runFixtureTurbo(directory, "run", "format:check");
		expect(failed.status, failed.stdout + failed.stderr).not.toBe(0);

		writeFileSync(alphaFile, originalAlpha);
		const restored = runFixtureTurbo(directory, "run", "format:check");
		expect(restored.status, restored.stdout + restored.stderr).toBe(0);
		expect(restored.stdout).toContain("3 cached, 3 total");
	},
);

test(
	"coverage runs bounded parallel suites by default and serializes when concurrency is 1",
	serviceCompositionTests,
	() => {
		const defaultCoverage = output("coverage");
		expect(defaultCoverage).toMatch(
			/WALLPAPERDB_SUITE_SLOTS=2 WALLPAPERDB_DOCKER_SLOTS=1 .*run coverage --filter=\/\/ .*--concurrency=12/,
		);
		expect(output("coverage", "COVERAGE_CONCURRENCY=1")).toMatch(
			/WALLPAPERDB_SUITE_SLOTS=1 WALLPAPERDB_DOCKER_SLOTS=1 .*run coverage --filter=\/\/ .*--concurrency=1\b/,
		);
		expect(output("coverage", "CI_CONCURRENCY=1")).toMatch(
			/WALLPAPERDB_SUITE_SLOTS=1 WALLPAPERDB_DOCKER_SLOTS=1 .*run coverage --filter=\/\/ .*--concurrency=1\b/,
		);
		expect(
			output(
				"coverage",
				"COVERAGE_CONCURRENCY=3",
				"COVERAGE_DOCKER_CONCURRENCY=2",
			),
		).toMatch(
			/WALLPAPERDB_SUITE_SLOTS=3 WALLPAPERDB_DOCKER_SLOTS=2 .*run coverage --filter=\/\/ .*--concurrency=12/,
		);
	},
);
