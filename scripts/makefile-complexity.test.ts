import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { env, plannedTask, turboPlan } from "./lib/make-dry-run.ts";
import { commandTests } from "./test-tags.ts";

type PlannedCheck = { task: string; command: string; directory: string };

/** Directories of the workspaces whose functions make check-crap scores. */
function crapWorkspaces() {
	return turboPlan(["check-crap", "TURBO_FLAGS=--dry=json"])
		.filter(
			({ task, command }: PlannedCheck) =>
				task === "check-crap" && command !== "<NONEXISTENT>",
		)
		.map(({ directory }: PlannedCheck) => directory)
		.sort() as string[];
}

test(
	"the complexity check reads the workspaces that make check-crap scores",
	commandTests,
	() => {
		// Every function exceeds zero, so the check lists all of them.
		const result = spawnSync(
			process.execPath,
			["packages/coverage-tools/bin/crap.mjs", "complexity"],
			{
				encoding: "utf8",
				env: { ...env, CRAP_THRESHOLD: "0" },
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		expect(result.status, result.stderr).toBe(1);
		const workspaces = result.stdout
			.trim()
			.split("\n")
			.slice(1)
			.map((line) => line.split("\t")[1].split("/src/")[0]);
		expect([...new Set(workspaces)].sort()).toEqual(crapWorkspaces());
	},
);

test(
	"a cached complexity pass expires when its limit, tool, or any source it reads changes",
	commandTests,
	() => {
		const complexity = plannedTask("lint", "root", "lint:complexity");
		const workspaces = crapWorkspaces();
		const sources = spawnSync(
			"git",
			[
				"ls-files",
				...workspaces.flatMap((directory) => [
					`${directory}/package.json`,
					`${directory}/src`,
				]),
			],
			{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
		)
			.stdout.trim()
			.split("\n");
		expect(sources.length).toBeGreaterThan(workspaces.length);
		expect(
			["pnpm-workspace.yaml", ...sources].filter(
				(file) => !Object.hasOwn(complexity.inputs, file),
			),
		).toEqual([]);
		expect(complexity.dependencies).toContain(
			"@wallpaperdb/coverage-tools#build:tools",
		);
		expect(complexity.resolvedTaskDefinition.env).toContain("CRAP_THRESHOLD");
	},
);
