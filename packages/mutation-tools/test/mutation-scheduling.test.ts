import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { orderWorkspaceStages } from "../src/lib/mutation-checkpoint.ts";
import { catalog } from "../src/lib/mutation-catalog.ts";
import { nextStageAttempt } from "../src/lib/mutation-coordinator.ts";
import type { StageEvidence } from "../src/lib/mutation-stage.ts";

const web = { id: "apps/web:unit", workspace: "apps/web", suite: "unit" };
const gatewayUnit = {
	id: "apps/gateway:unit",
	workspace: "apps/gateway",
	suite: "unit",
};
const gatewayIntegration = {
	id: "apps/gateway:integration",
	workspace: "apps/gateway",
	suite: "integration",
};
const auth = {
	id: "packages/auth:unit",
	workspace: "packages/auth",
	suite: "unit",
};
const jobs = [web, gatewayIntegration, auth, gatewayUnit];

test("a continuation cursor keeps the workspace together and resumes compatible integration", () => {
	const ordered = orderWorkspaceStages(jobs, gatewayIntegration.id, () => true);
	expect(ordered).toEqual([gatewayIntegration, gatewayUnit, auth, web]);
});

test("an integration cursor starts with unit when its evidence is incomplete", () => {
	const ordered = orderWorkspaceStages(
		jobs,
		gatewayIntegration.id,
		() => false,
	);
	expect(ordered).toEqual([gatewayUnit, gatewayIntegration, auth, web]);
});

function createFixture(root: string, names: string[]) {
	const log = join(root, "dispatch.log");
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(root, ".gitignore"),
		"node_modules\nreports/\ndispatch.log\n",
	);
	writeFileSync(join(root, "package.json"), '{"name":"test-root"}');
	const workspaces: Record<string, object> = {
		".": { decision: "excluded", reason: "Tooling", followUp: "example" },
	};
	for (const name of names) {
		const workspace = `packages/${name}`;
		const cwd = join(root, workspace);
		mkdirSync(join(cwd, "src"), { recursive: true });
		mkdirSync(join(cwd, "test"));
		writeFileSync(
			join(cwd, "package.json"),
			JSON.stringify({ name: `@wallpaperdb/${name}`, type: "module" }),
		);
		writeFileSync(
			join(cwd, "mutation.config.json"),
			'{"suites":{"unit":{"vitest":{"configFile":"vitest.config.js","related":false}}}}',
		);
		writeFileSync(
			join(cwd, "src/index.js"),
			"export function calculate() { return 1 + 2; }\n",
		);
		writeFileSync(
			join(cwd, "test/index.test.js"),
			`import { expect, test } from "vitest";
import { calculate } from "../src/index.js";
test("runs the calculation", () => { calculate(); expect(calculate).toBeTypeOf("function"); });\n`,
		);
		writeFileSync(
			join(cwd, "vitest.config.js"),
			"export default { test: { maxWorkers: 1, fileParallelism: false } };\n",
		);
		symlinkSync(
			fileURLToPath(new URL("../node_modules", import.meta.url)),
			join(cwd, "node_modules"),
		);
		workspaces[workspace] = { decision: "enabled", stages: ["unit"] };
	}
	writeFileSync(
		join(root, "mutation.inventory.json"),
		JSON.stringify({ workspaces }),
	);
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync(
		"git",
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgSign=false",
			"commit",
			"-qm",
			"fixture",
		],
		{ cwd: root },
	);
	return {
		log,
		run(args: string[], ci: boolean, cwd = root) {
			return spawnSync(
				process.execPath,
				[
					fileURLToPath(
						new URL(
							ci ? "../src/mutation-ci.ts" : "../bin/mutation.mjs",
							import.meta.url,
						),
					),
					...args,
				],
				{
					cwd,
					env: {
						...process.env,
						GITHUB_ACTIONS: ci ? "true" : "",
						PATH: `${bin}:${process.env.PATH}`,
						MUTATION_DISPATCH_LOG: log,
					},
					encoding: "utf8",
					timeout: 30_000,
				},
			);
		},
	};
}

function installTurboProbe(root: string, body: string) {
	const bin = join(root, "node_modules/.bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "turbo"),
		`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(process.env.MUTATION_DISPATCH_LOG, process.argv[4] + "\\n");
${body}
`,
		{ mode: 0o755 },
	);
}

test("a failed Turbo task is reported without blocking the next workspace", () => {
	const root = mkdtempSync(join(tmpdir(), "mutation-dispatch-"));
	try {
		const { log, run } = createFixture(root, ["alpha", "beta"]);
		installTurboProbe(root, "process.exit(3);");
		const result = run(["--scope", "all", "--offline"], true);
		expect(result.status, result.stdout + result.stderr).toBe(1);
		expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
			"--filter=@wallpaperdb/alpha",
			"--filter=@wallpaperdb/beta",
		]);
		const report = JSON.parse(
			readFileSync(join(root, "reports/mutation/summary.json"), "utf8"),
		);
		expect(report.outcome).toBe("failed");
		expect(report.stages).toMatchObject([
			{ workspace: "packages/alpha", outcome: "failed" },
			{ workspace: "packages/beta", outcome: "failed" },
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform !== "linux")(
	"CI reports its deadline and reaps a worker left behind by Turbo",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "mutation-deadline-"));
		try {
			const { log, run } = createFixture(root, ["alpha", "beta"]);
			installTurboProbe(
				root,
				`
const { spawn } = require("node:child_process");
const log = process.env.MUTATION_DISPATCH_LOG;
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`
  const { spawn } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  process.on("message", () => {
    const late = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], {
      detached: true,
      stdio: "ignore"
    });
    late.unref();
    writeFileSync(process.env.MUTATION_DISPATCH_LOG + ".late-pid", String(late.pid));
    process.send("spawned");
  });
  setTimeout(() => process.exit(), 8000);
`)}], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
fs.writeFileSync(log + ".pid", String(child.pid));
process.on("SIGTERM", () => {
  fs.appendFileSync(log, "SIGTERM\\n");
  child.once("message", () => process.exit(0));
  child.send("spawn");
});
setInterval(() => {}, 1000);`,
			);
			const result = run(
				["--scope", "all", "--offline", "--budget", "2"],
				true,
			);
			expect(result.status, result.stdout + result.stderr).toBe(2);
			expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
				"--filter=@wallpaperdb/alpha",
				"SIGTERM",
			]);
			const report = JSON.parse(
				readFileSync(join(root, "reports/mutation/summary.json"), "utf8"),
			);
			expect(report).toMatchObject({
				outcome: "incomplete",
				checkpointSaved: true,
				stages: [{ workspace: "packages/alpha", outcome: "ci-deadline" }],
			});
			for (const suffix of ["pid", "late-pid"]) {
				const pid = readFileSync(`${log}.${suffix}`, "utf8");
				const stat = `/proc/${pid}/stat`;
				await expect
					.poll(() => {
						try {
							return readFileSync(stat, "utf8").includes(") Z ");
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "ENOENT")
								return true;
							throw error;
						}
					})
					.toBe(true);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test("the catalog narrows source changes and widens a workspace when its tests change", () => {
	const root = mkdtempSync(join(tmpdir(), "mutation-catalog-"));
	try {
		createFixture(root, ["alpha", "beta"]);
		const options = { scope: "changed", base: "HEAD" };
		writeFileSync(
			join(root, "packages/alpha/src/index.js"),
			"export const value = 2;",
		);
		expect(catalog(root, options).jobs).toMatchObject([
			{
				workspace: "packages/alpha",
				mutate: ["src/index.js"],
				scope: "changed",
			},
			{ workspace: "packages/beta", mutate: [], scope: "changed" },
		]);
		writeFileSync(
			join(root, "packages/alpha/test/helper.js"),
			"export const value = 1;",
		);
		expect(catalog(root, options).jobs).toMatchObject([
			{ workspace: "packages/alpha", mutate: ["src/index.js"], scope: "all" },
			{ workspace: "packages/beta", mutate: [], scope: "changed" },
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("an unavailable remote checkpoint still publishes a no-changes result", () => {
	const root = mkdtempSync(join(tmpdir(), "mutation-remote-fallback-"));
	try {
		const { log, run } = createFixture(root, ["alpha"]);
		writeFileSync(join(root, "bin/gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const result = run(
			["--scope", "changed", "--base", "HEAD", "--budget", "5"],
			true,
		);
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(existsSync(log)).toBe(false);
		const report = JSON.parse(
			readFileSync(join(root, "reports/mutation/summary.json"), "utf8"),
		);
		expect(report).toMatchObject({
			outcome: "no-changes",
			remote: "unavailable-bounded-cold-fallback",
			stages: [],
			checkpointSaved: true,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a repeated stage stall is counted only for the same inputs and resets after discovery", () => {
	const root = mkdtempSync(join(tmpdir(), "mutation-stage-attempt-"));
	try {
		createFixture(root, ["alpha"]);
		const [job] = catalog(root, { scope: "all", base: "HEAD" }).jobs;
		const { inputDigest } = job.context;
		const prior = { inputDigest, noProgress: 2 };
		expect(nextStageAttempt(job, null, null, null, prior)).toEqual({
			inputDigest,
			noProgress: 3,
		});
		expect(
			nextStageAttempt(job, null, null, null, {
				...prior,
				inputDigest: "previous",
			}),
		).toEqual({ inputDigest, noProgress: 1 });
		const observed: StageEvidence = {
			inputDigest,
			report: { schemaVersion: "1.0", files: {}, testFiles: {} },
			discovery: { files: job.sourceFiles, selected: job.mutate, total: 0 },
		};
		expect(nextStageAttempt(job, null, null, observed, prior)).toEqual({
			inputDigest,
			noProgress: 0,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the first-survivor command stops the installed runner and leaves shared checkpoints alone", () => {
	const root = mkdtempSync(join(tmpdir(), "mutation-survivor-"));
	try {
		const { run } = createFixture(root, ["alpha"]);
		const result = run(
			["--survivors", "1", "--budget", "20"],
			false,
			join(root, "packages/alpha"),
		);
		expect(result.status, result.stdout + result.stderr).toBe(0);
		const report = JSON.parse(
			readFileSync(
				join(root, "packages/alpha/reports/mutation/survivors/summary.json"),
				"utf8",
			),
		);
		expect(report.outcome).toBe("survivor-limit-reached");
		expect(report.processed).toBeLessThan(report.total);
		expect(report.selectedScopeComplete).toBe(false);
		expect(report.checkpointSaved).toBe(false);
		expect(report.survivors.mutants).toHaveLength(1);
		expect(report.survivors.mutants[0]).toMatchObject({
			file: "src/index.js",
			status: "Survived",
		});
		expect(report.stages[0]).toMatchObject({
			outcome: "survivor-limit-reached",
			executed: 1,
			runnerTimingsComplete: true,
		});
		expect(existsSync(join(root, ".git/mutation"))).toBe(false);
		expect(existsSync(join(root, "reports/mutation"))).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
