import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { repositoryRoot } from "../src/repository-root.mjs";

test.each([
	{ args: ["--unknown"], error: /Unknown coverage argument/ },
	{ args: ["--package", "../escape"], error: /Select workspace short names/ },
])(
	"coverage CLI rejects $args before starting collection",
	({ args, error }) => {
		const run = spawnSync(
			process.execPath,
			[
				join(repositoryRoot(), "packages/coverage-runtime/dist/command.mjs"),
				...args,
			],
			{
				encoding: "utf8",
				env: { ...process.env },
				timeout: 30000,
			},
		);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toMatch(error);
	},
);

test("tier CLI rejects an unconfigured tier before creating an attempt", async () => {
	const directory = await mkdtemp(join(tmpdir(), "tier-selection-"));
	try {
		await writeFile(
			join(directory, "matrix.json"),
			JSON.stringify({ workspaces: [], tiers: [] }),
		);
		const run = spawnSync(
			process.execPath,
			[
				join(repositoryRoot(), "packages/coverage-runtime/dist/run-tier.mjs"),
				"missing-tier",
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					WALLPAPERDB_COVERAGE_REPO_OUTPUT_ROOT: directory,
				},
				timeout: 30000,
			},
		);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toMatch(/Select a configured Vitest tier/);
		expect(existsSync(join(directory, "runs"))).toBe(false);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test.each([0, 1])("the tier records exit code %i", async (code) => {
	const root = repositoryRoot();
	const workspace = join(root, "packages/coverage-runtime");
	const directory = await mkdtemp(join(tmpdir(), "workspace-tier-"));
	try {
		await Promise.all([
			symlink(join(workspace, "node_modules"), join(directory, "node_modules")),
			writeFile(join(directory, "package.json"), '{"type":"module"}'),
			writeFile(
				join(directory, "vitest.config.mjs"),
				"export default {test:{globals:true,include:['worker.test.mjs']}};",
			),
			writeFile(
				join(directory, "worker.test.mjs"),
				`test("worker environment", () => {
					expect(process.env.NODE_OPTIONS ?? "").toBe("");
					expect(${code}).toBe(0);
				});`,
			),
			writeFile(
				join(directory, "matrix.json"),
				JSON.stringify({
					workspaces: [],
					tiers: [
						{
							id: "workspace-test",
							workspace: "packages/coverage-runtime",
							runtime: directory,
							config: "vitest.config.mjs",
							script: "test:unit",
							coverage: false,
							containers: false,
							args: [],
						},
					],
				}),
			),
		]);
		const env = {
			...process.env,
			NODE_OPTIONS: "",
			WALLPAPERDB_COVERAGE_REPO_OUTPUT_ROOT: directory,
		};
		const run = spawnSync(
			process.execPath,
			[join(workspace, "dist/run-tier.mjs"), "workspace-test"],
			{ encoding: "utf8", env, timeout: 30000 },
		);
		expect(run.status, run.stdout + run.stderr).toBe(code);
		const { directory: attempt } = JSON.parse(
			await readFile(
				join(directory, "runs/workspace-test/latest.json"),
				"utf8",
			),
		);
		expect(
			JSON.parse(await readFile(join(attempt, "exit.json"), "utf8")),
		).toMatchObject({ code, implementationChangedDuringRun: false });
		expect(existsSync(join(attempt, "tests.json"))).toBe(false);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
