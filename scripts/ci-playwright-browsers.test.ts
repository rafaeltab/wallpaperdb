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
	"CRAP_THRESHOLD",
]) {
	delete env[selector];
}

function makePlan(
	overrides: Record<string, string | undefined> = {},
): TurboDryRunPlan {
	return {
		tasks: COVERAGE_BROWSER_TASKS.map(({ taskId }) => {
			const status = Object.hasOwn(overrides, taskId)
				? overrides[taskId]
				: "HIT";
			return {
				taskId,
				cache: status === undefined ? undefined : { status },
			};
		}),
	};
}

test(
	"skips browser installation when every browser-requiring coverage task is a Turbo cache HIT",
	functionalDetailTests,
	() => {
		expect(requiredPlaywrightBrowsers(makePlan())).toEqual([]);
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
					"@wallpaperdb/factory#test:integration:frontend": "MISS",
				}),
			),
		).toEqual(["chromium", "firefox"]);
	},
);

test(
	"fails safe by installing browsers when a required task is absent or has an unknown cache status",
	functionalDetailTests,
	() => {
		const withoutWebUnit: TurboDryRunPlan = {
			tasks: makePlan().tasks.filter(
				(task) => task.taskId !== "@wallpaperdb/web#test:unit:browser",
			),
		};
		expect(requiredPlaywrightBrowsers(withoutWebUnit)).toEqual(["chromium"]);

		const withoutFactory: TurboDryRunPlan = {
			tasks: makePlan().tasks.filter(
				(task) =>
					task.taskId !== "@wallpaperdb/factory#test:integration:frontend",
			),
		};
		expect(requiredPlaywrightBrowsers(withoutFactory)).toEqual([
			"chromium",
			"firefox",
		]);

		expect(
			requiredPlaywrightBrowsers(
				makePlan({ "@wallpaperdb/web#test:integration:browser": undefined }),
			),
		).toEqual(["chromium"]);

		expect(
			requiredPlaywrightBrowsers(
				makePlan({
					"@wallpaperdb/factory#test:integration:frontend": "UNKNOWN",
				}),
			),
		).toEqual(["chromium", "firefox"]);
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
	"CLI reads a Turbo dry-run plan from stdin and prints space-separated required browsers",
	functionalDetailTests,
	() => {
		const runCli = (input: string) =>
			spawnSync(process.execPath, ["scripts/ci-playwright-browsers.ts"], {
				input,
				encoding: "utf8",
			});

		const allHit = runCli(JSON.stringify(makePlan()));
		expect(allHit.status, allHit.stderr).toBe(0);
		expect(allHit.stdout).toBe("");

		const chromiumOnly = runCli(
			JSON.stringify(
				makePlan({ "@wallpaperdb/web#test:unit:browser": "MISS" }),
			),
		);
		expect(chromiumOnly.status, chromiumOnly.stderr).toBe(0);
		expect(chromiumOnly.stdout).toBe("chromium\n");

		const both = runCli(
			JSON.stringify(
				makePlan({
					"@wallpaperdb/factory#test:integration:frontend": "MISS",
				}),
			),
		);
		expect(both.status, both.stderr).toBe(0);
		expect(both.stdout).toBe("chromium firefox\n");

		const invalid = runCli("{broken");
		expect(invalid.status).not.toBe(0);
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
				env,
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
	serviceCompositionTests,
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
		// web-e2e launches browsers only in test:e2e, never during make coverage.
		const e2eOnlyBrowserWorkspaces = new Set(["@wallpaperdb/web-e2e"]);

		for (const workspace of playwrightWorkspaces) {
			expect(
				trackedWorkspaces.has(workspace) ||
					e2eOnlyBrowserWorkspaces.has(workspace),
				`Playwright workspace ${workspace} must have its coverage browser tasks tracked in COVERAGE_BROWSER_TASKS`,
			).toBe(true);
		}
	},
);
