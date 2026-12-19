import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { expect, test } from "vitest";
import { isolatedTurboEnvironment } from "./lib/turbo-environment.ts";
import { functionalDetailTests, serviceCompositionTests } from "./test-tags.ts";

const repository = resolve(import.meta.dirname, "..");

// Turbo adds every workspace the root manifest depends on to the global hash,
// so a root dependency on a tooling workspace invalidates every task on each
// edit to it.
test.each([
	"@wallpaperdb/scripts",
	"@wallpaperdb/biome-test-rules",
	"@wallpaperdb/architecture-checker",
	"@wallpaperdb/limit-file-size",
])(
	"root manifest does not depend on %s",
	functionalDetailTests,
	(workspace) => {
		const manifest = JSON.parse(
			readFileSync(resolve(repository, "package.json"), "utf8"),
		);
		expect(Object.keys(manifest.dependencies ?? {})).not.toContain(workspace);
		expect(Object.keys(manifest.devDependencies ?? {})).not.toContain(
			workspace,
		);
	},
);

test(
	"scripts build hashes exactly the files its compilation reads",
	serviceCompositionTests,
	() => {
		const scripts = resolve(repository, "scripts");
		const compiled = spawnSync(
			resolve(scripts, "node_modules/.bin/tsc"),
			["--project", "tsconfig.coverage.json", "--listFilesOnly"],
			{ cwd: scripts, encoding: "utf8" },
		);
		expect(compiled.status, compiled.stderr).toBe(0);
		const workspaceSources = compiled.stdout
			.split("\n")
			.filter(Boolean)
			.map((file) => relative(scripts, file))
			.filter(
				(file) => !file.startsWith("..") && !file.includes("node_modules"),
			);
		expect(workspaceSources).toContain("operator-inbox.ts");

		const dryRun = spawnSync(
			resolve(repository, "node_modules/.bin/turbo"),
			["run", "build", "--filter=@wallpaperdb/scripts", "--dry=json"],
			{
				cwd: repository,
				encoding: "utf8",
				env: isolatedTurboEnvironment(process.env),
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		expect(dryRun.status, dryRun.stderr).toBe(0);
		const build = JSON.parse(dryRun.stdout).tasks.find(
			(task: { taskId: string }) =>
				task.taskId === "@wallpaperdb/scripts#build",
		);
		const hashedInputs = Object.keys(build.inputs);

		expect(hashedInputs.sort()).toEqual(
			[
				...workspaceSources,
				"package.json",
				"tsconfig.coverage.json",
				"turbo.json",
			].sort(),
		);
	},
);
