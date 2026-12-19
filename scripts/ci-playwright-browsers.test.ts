import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	COVERAGE_BROWSER_TASKS,
	parseDryRunRequiredBrowsers,
	requiredPlaywrightBrowsers,
	type TurboDryRunPlan,
} from "./ci-playwright-browsers.ts";
import { functionalDetailTests, serviceCompositionTests } from "./test-tags.ts";

function makeCoverageEnv(): NodeJS.ProcessEnv {
	const childEnv: NodeJS.ProcessEnv = {
		...process.env,
		MAKEFLAGS: "",
		MFLAGS: "",
		MAKELEVEL: "0",
	};
	for (const selector of ["PACKAGE", "FORCE", "TURBO_FLAGS"]) {
		delete childEnv[selector];
	}
	return childEnv;
}

function makePlan(
	overrides: Record<string, string | undefined> = {},
	extraTasks: TurboDryRunPlan["tasks"] = [],
): TurboDryRunPlan {
	return {
		tasks: [
			...COVERAGE_BROWSER_TASKS.map(({ taskId }) => {
				const status = Object.hasOwn(overrides, taskId)
					? overrides[taskId]
					: "HIT";
				return {
					taskId,
					cache: status === undefined ? undefined : { status },
				};
			}),
			...extraTasks,
		],
	};
}

function runCli(input: string) {
	return spawnSync(process.execPath, ["scripts/ci-playwright-browsers.ts"], {
		input,
		encoding: "utf8",
	});
}

test(
	"skips browser installation when every browser-requiring coverage task is a Turbo cache HIT",
	functionalDetailTests,
	() => {
		expect(requiredPlaywrightBrowsers(makePlan())).toEqual([]);
	},
);

test(
	"skips browser installation when all browser coverage tasks HIT even while non-browser coverage tasks MISS",
	functionalDetailTests,
	() => {
		const plan = makePlan({}, [
			{ taskId: "@wallpaperdb/asset#test:unit", cache: { status: "MISS" } },
			{
				taskId: "@wallpaperdb/factory-frontend#test:unit",
				cache: { status: "MISS" },
			},
			{ taskId: "@wallpaperdb/web#test:unit:node", cache: { status: "MISS" } },
		]);
		expect(requiredPlaywrightBrowsers(plan)).toEqual([]);
	},
);

test.each([
	"@wallpaperdb/web#test:unit:browser",
	"@wallpaperdb/web#test:integration:browser",
	"@wallpaperdb/react-muuri#test:unit",
])(
	"requests only Chromium when %s is a cache MISS and factory frontend integration is a HIT",
	functionalDetailTests,
	(missingTaskId) => {
		expect(
			requiredPlaywrightBrowsers(makePlan({ [missingTaskId]: "MISS" })),
		).toEqual(["chromium"]);
	},
);

test(
	"requests Chromium and Firefox when factory frontend integration is a cache MISS",
	functionalDetailTests,
	() => {
		expect(
			requiredPlaywrightBrowsers(
				makePlan({
					"@wallpaperdb/factory-frontend#test:integration": "MISS",
				}),
			),
		).toEqual(["chromium", "firefox"]);
	},
);

test.each([
	{
		name: "absent Chromium-only task",
		plan: {
			tasks: makePlan().tasks.filter(
				(task) => task.taskId !== "@wallpaperdb/web#test:unit:browser",
			),
		},
		expected: ["chromium"],
	},
	{
		name: "absent factory frontend integration task",
		plan: {
			tasks: makePlan().tasks.filter(
				(task) =>
					task.taskId !== "@wallpaperdb/factory-frontend#test:integration",
			),
		},
		expected: ["chromium", "firefox"],
	},
	{
		name: "missing cache object on Chromium-only task",
		plan: makePlan({ "@wallpaperdb/web#test:integration:browser": undefined }),
		expected: ["chromium"],
	},
	{
		name: "unknown cache status on factory frontend integration task",
		plan: makePlan({
			"@wallpaperdb/factory-frontend#test:integration": "UNKNOWN",
		}),
		expected: ["chromium", "firefox"],
	},
])(
	"fails safe by installing required browsers on $name",
	functionalDetailTests,
	({ plan, expected }) => {
		expect(requiredPlaywrightBrowsers(plan)).toEqual(expected);
	},
);

test(
	"rejects invalid JSON and dry-run payloads missing a tasks array",
	functionalDetailTests,
	() => {
		expect(() => parseDryRunRequiredBrowsers("not-json")).toThrow();
		expect(() => parseDryRunRequiredBrowsers("{}")).toThrow(
			/missing a tasks array/i,
		);
	},
);

test(
	"parses dry-run payloads and treats unreadable tasks and cache states as misses",
	functionalDetailTests,
	() => {
		const hit = { status: "HIT" };
		expect(
			parseDryRunRequiredBrowsers(
				JSON.stringify({
					tasks: COVERAGE_BROWSER_TASKS.map(({ taskId }) => ({
						taskId,
						cache: hit,
					})),
				}),
			),
		).toEqual([]);
		expect(
			parseDryRunRequiredBrowsers(
				JSON.stringify({
					tasks: [
						null,
						"@wallpaperdb/web#test:unit:browser",
						{ taskId: 7, cache: hit },
						{ taskId: "@wallpaperdb/web#test:unit:browser", cache: "HIT" },
						{
							taskId: "@wallpaperdb/web#test:integration:browser",
							cache: { status: 1 },
						},
						{ taskId: "@wallpaperdb/react-muuri#test:unit", cache: null },
						{ taskId: "@wallpaperdb/factory-frontend#test:integration" },
					],
				}),
			),
		).toEqual(["chromium", "firefox"]);
		expect(
			parseDryRunRequiredBrowsers(
				JSON.stringify({
					tasks: [
						{
							taskId: "@wallpaperdb/factory-frontend#test:integration",
							cache: hit,
						},
						{ taskId: "@wallpaperdb/web#test:unit:browser", cache: hit },
						{ taskId: "@wallpaperdb/web#test:integration:browser", cache: hit },
						{ taskId: "@wallpaperdb/react-muuri#test:unit", cache: {} },
					],
				}),
			),
		).toEqual(["chromium"]);
	},
);

test.each([
	{
		name: "all browser tasks cached",
		plan: makePlan(),
		expectedStdout: "",
	},
	{
		name: "only a Chromium task misses",
		plan: makePlan({ "@wallpaperdb/web#test:unit:browser": "MISS" }),
		expectedStdout: "chromium\n",
	},
	{
		name: "factory frontend integration misses",
		plan: makePlan({
			"@wallpaperdb/factory-frontend#test:integration": "MISS",
		}),
		expectedStdout: "chromium firefox\n",
	},
])(
	"CLI prints required browsers on stdout when $name",
	serviceCompositionTests,
	({ plan, expectedStdout }) => {
		const result = runCli(JSON.stringify(plan));
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(expectedStdout);
	},
);

test(
	"CLI exits non-zero when stdin is not valid Turbo dry-run JSON",
	serviceCompositionTests,
	() => {
		const result = runCli("{broken");
		expect(result.status).not.toBe(0);
	},
);

test(
	"every tracked browser coverage task exists as a cacheable task in the live coverage Turbo plan",
	serviceCompositionTests,
	() => {
		const result = spawnSync(
			"make",
			["--no-print-directory", "coverage", "TURBO_FLAGS=--dry=json"],
			{
				encoding: "utf8",
				env: makeCoverageEnv(),
				maxBuffer: 32 * 1024 * 1024,
			},
		);
		expect(result.status, result.stderr).toBe(0);

		const plan = JSON.parse(result.stdout) as {
			tasks: Array<{
				taskId: string;
				command: string;
				resolvedTaskDefinition: { cache: boolean };
			}>;
		};
		const byId = new Map(plan.tasks.map((task) => [task.taskId, task]));

		for (const { taskId } of COVERAGE_BROWSER_TASKS) {
			const planned = byId.get(taskId);
			expect(
				planned,
				`${taskId} must be planned by make coverage`,
			).toBeTruthy();
			expect(planned?.command).not.toBe("<NONEXISTENT>");
			expect(planned?.resolvedTaskDefinition.cache).toBe(true);
		}
	},
);

test(
	"every workspace with a Playwright dependency is accounted for in coverage browser tracking",
	functionalDetailTests,
	() => {
		const playwrightWorkspaces: string[] = [];
		for (const parent of ["apps", "packages"]) {
			for (const entry of readdirSync(parent, { withFileTypes: true })) {
				if (!entry.isDirectory()) continue;
				const manifestPath = join(parent, entry.name, "package.json");
				const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
					name: string;
					dependencies?: Record<string, string>;
					devDependencies?: Record<string, string>;
				};
				const allDeps = {
					...manifest.dependencies,
					...manifest.devDependencies,
				};
				if (
					Object.keys(allDeps).some(
						(dep) =>
							dep === "playwright" ||
							dep === "@playwright/test" ||
							dep === "@vitest/browser-playwright",
					)
				) {
					playwrightWorkspaces.push(manifest.name);
				}
			}
		}

		const trackedWorkspaces = new Set(
			COVERAGE_BROWSER_TASKS.map(({ taskId }) => taskId.split("#")[0]),
		);
		// web-e2e and factory launch browsers only in test:e2e, never during make coverage.
		const e2eOnlyBrowserWorkspaces = new Set([
			"@wallpaperdb/web-e2e",
			"@wallpaperdb/factory",
		]);

		for (const workspace of playwrightWorkspaces) {
			expect(
				trackedWorkspaces.has(workspace) ||
					e2eOnlyBrowserWorkspaces.has(workspace),
				`Playwright workspace ${workspace} must have its coverage browser tasks tracked in COVERAGE_BROWSER_TASKS`,
			).toBe(true);
		}
	},
);

function workflowJobs(workflow: "ci" | "e2e") {
	const source = readFileSync(
		new URL(`../.github/workflows/${workflow}.yml`, import.meta.url),
		"utf8",
	);
	const jobs = new Map<string, string>();
	for (const section of source.split(/^ {2}(?=[\w-]+:\n)/m)) {
		const match = section.match(/^([\w-]+):\n/);
		if (match) {
			jobs.set(match[1], section);
		}
	}
	return jobs;
}

test(
	"browser install scripts preserve local --with-deps installs and expose headless-shell CI installs without --with-deps",
	functionalDetailTests,
	() => {
		const readScripts = (manifestPath: string) =>
			(
				JSON.parse(readFileSync(manifestPath, "utf8")) as {
					scripts: Record<string, string>;
				}
			).scripts;

		const factoryFrontend = readScripts(
			"packages/factory-frontend/package.json",
		);
		const webE2e = readScripts("apps/web-e2e/package.json");
		const web = readScripts("apps/web/package.json");
		const reactMuuri = readScripts("packages/react-muuri/package.json");

		// Local developer install scripts retain system dependencies and full Chromium.
		expect(factoryFrontend["test:browser:install"]).toBe(
			"playwright install --with-deps chromium firefox",
		);
		expect(webE2e["test:browser:install"]).toBe(
			"playwright install --with-deps chromium",
		);
		expect(web["test:browser:install"]).toBe(
			"playwright install --with-deps chromium",
		);
		expect(reactMuuri["test:browser:install"]).toBe(
			"playwright install --with-deps chromium",
		);

		// CI install scripts drop --with-deps on ubuntu-24.04 and use --only-shell for Chromium.
		expect(factoryFrontend["test:browser:install:ci"]).toBe(
			"playwright install --only-shell chromium firefox",
		);
		expect(factoryFrontend["test:browser:install:ci:chromium"]).toBe(
			"playwright install --only-shell chromium",
		);
		expect(webE2e["test:browser:install:ci"]).toBe(
			"playwright install --only-shell chromium",
		);
	},
);

test(
	"CI workflow installs only needed headless browsers without --with-deps, and every browser when Turbo predicts a cache hit",
	functionalDetailTests,
	() => {
		const ciJob = workflowJobs("ci").get("ci");
		expect(ciJob).toBeDefined();
		expect(ciJob).toContain("runs-on: ubuntu-24.04");
		expect(ciJob).toContain(
			"make --no-print-directory coverage TURBO_FLAGS='--dry=json' | node scripts/ci-playwright-browsers.ts",
		);
		expect(ciJob).toContain(
			'if [[ -z "$browsers" ]]; then\n            browsers="chromium firefox"',
		);
		expect(ciJob).not.toContain(
			"steps.playwright-browsers.outputs.browsers != ''",
		);
		expect(ciJob).toContain(
			"make run PACKAGE=factory-frontend SCRIPT=test:browser:install:ci:chromium",
		);
		expect(ciJob).toContain(
			"make run PACKAGE=factory-frontend SCRIPT=test:browser:install:ci",
		);
		expect(ciJob).not.toMatch(/SCRIPT=test:browser:install(?:\s|$)/);
		expect(ciJob?.indexOf("run: make check")).toBeLessThan(
			ciJob?.indexOf("node scripts/ci-playwright-browsers.ts") ?? -1,
		);
		expect(
			ciJob?.indexOf("node scripts/ci-playwright-browsers.ts"),
		).toBeLessThan(ciJob?.indexOf("run: make coverage") ?? -1);
	},
);

test(
	"E2E workflows install only Chromium headless shell without --with-deps and drop Firefox from container E2E",
	functionalDetailTests,
	() => {
		const jobs = workflowJobs("e2e");
		const browserE2e = jobs.get("e2e");
		const containerE2e = jobs.get("container_e2e");

		expect(browserE2e).toBeDefined();
		expect(browserE2e).toContain("runs-on: ubuntu-24.04");
		expect(browserE2e).toContain(
			"make run PACKAGE=web-e2e SCRIPT=test:browser:install:ci",
		);
		expect(browserE2e).not.toMatch(/SCRIPT=test:browser:install(?:\s|$)/);

		expect(containerE2e).toBeDefined();
		expect(containerE2e).toContain("runs-on: ubuntu-24.04");
		expect(containerE2e).toContain(
			"make run PACKAGE=factory-frontend SCRIPT=test:browser:install:ci:chromium",
		);
		expect(containerE2e).not.toMatch(
			/SCRIPT=test:browser:install(?::ci)?(?:\s|$)/,
		);
	},
);
