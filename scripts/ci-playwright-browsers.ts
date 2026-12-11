import { readFileSync } from "node:fs";

export type PlaywrightBrowser = "chromium" | "firefox";

export interface BrowserTaskRequirement {
	readonly taskId: string;
	readonly browsers: readonly PlaywrightBrowser[];
}

export interface TurboDryRunTask {
	readonly taskId: string;
	readonly cache?: {
		readonly status?: string;
	};
}

export interface TurboDryRunPlan {
	readonly tasks: readonly TurboDryRunTask[];
}

const BROWSER_ORDER: readonly PlaywrightBrowser[] = ["chromium", "firefox"];

export const COVERAGE_BROWSER_TASKS: readonly BrowserTaskRequirement[] = [
	{
		taskId: "@wallpaperdb/factory-frontend#test:integration",
		browsers: ["chromium", "firefox"],
	},
	{
		taskId: "@wallpaperdb/web#test:unit:browser",
		browsers: ["chromium"],
	},
	{
		taskId: "@wallpaperdb/web#test:integration:browser",
		browsers: ["chromium"],
	},
	{
		taskId: "@wallpaperdb/react-muuri#test:unit",
		browsers: ["chromium"],
	},
];

export function requiredPlaywrightBrowsers(
	plan: TurboDryRunPlan,
): PlaywrightBrowser[] {
	const tasksById = new Map(plan.tasks.map((task) => [task.taskId, task]));
	const needed = new Set<PlaywrightBrowser>();

	for (const { taskId, browsers } of COVERAGE_BROWSER_TASKS) {
		const task = tasksById.get(taskId);
		if (task?.cache?.status === "HIT") {
			continue;
		}
		for (const browser of browsers) {
			needed.add(browser);
		}
	}

	return BROWSER_ORDER.filter((browser) => needed.has(browser));
}

export function parseDryRunRequiredBrowsers(
	rawJson: string,
): PlaywrightBrowser[] {
	const parsed: unknown = JSON.parse(rawJson);
	const tasks =
		typeof parsed === "object" && parsed !== null && "tasks" in parsed
			? parsed.tasks
			: undefined;
	if (!Array.isArray(tasks)) {
		throw new Error("Invalid Turbo dry-run plan: missing a tasks array.");
	}
	return requiredPlaywrightBrowsers({ tasks: tasks.flatMap(dryRunTask) });
}

/** Reads the fields a plan task needs; unreadable tasks and cache states fail safe as misses. */
function dryRunTask(task: unknown): TurboDryRunTask[] {
	if (typeof task !== "object" || task === null) return [];
	if (!("taskId" in task) || typeof task.taskId !== "string") return [];
	const cache = "cache" in task ? task.cache : undefined;
	const status =
		typeof cache === "object" && cache !== null && "status" in cache
			? cache.status
			: undefined;
	return [
		{
			taskId: task.taskId,
			cache: typeof status === "string" ? { status } : undefined,
		},
	];
}

if (import.meta.main) {
	const browsers = parseDryRunRequiredBrowsers(readFileSync(0, "utf8"));
	if (browsers.length > 0) {
		process.stdout.write(`${browsers.join(" ")}\n`);
	}
}
