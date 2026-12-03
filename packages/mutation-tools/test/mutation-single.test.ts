import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

let root: string;
let workspace: string;

function git(...args: string[]) {
	return execFileSync("git", args, { cwd: root });
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "mutation-standalone-"));
	workspace = join(root, "packages/fixture");
	mkdirSync(join(workspace, "src"), { recursive: true });
	writeFileSync(
		join(workspace, "package.json"),
		'{"name":"@wallpaperdb/fixture"}',
	);
	writeFileSync(
		join(workspace, "mutation.config.json"),
		'{"suites":{"unit":{"vitest":{"configFile":"vitest.config.js"}}}}',
	);
	writeFileSync(join(workspace, "src/index.js"), "export const total = 2;\n");
	writeFileSync(join(root, ".gitignore"), "reports/\n");
	git("init", "-q");
	git("add", ".");
	git(
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"-c",
		"commit.gpgSign=false",
		"commit",
		"-qm",
		"fixture",
	);
});

afterEach(() => {
	rmSync(root, { force: true, recursive: true });
});

function standalone(...args: string[]) {
	return spawnSync(
		process.execPath,
		[
			fileURLToPath(new URL("../src/mutation.ts", import.meta.url)),
			"--package",
			"fixture",
			"--base",
			"HEAD",
			"--offline",
			...args,
		],
		{ cwd: root, encoding: "utf8", timeout: 5000 },
	);
}

function readSummary() {
	return JSON.parse(
		readFileSync(join(workspace, "reports/mutation/unit/summary.json"), "utf8"),
	);
}

test("standalone diagnostics report no changes without establishing a baseline", () => {
	const result = standalone();
	expect(result.status, result.stdout + result.stderr).toBe(0);
	expect(result.stdout).toContain("No mutation sources selected");
	expect(readSummary()).toMatchObject({
		outcome: "no-changes",
		workspace: "packages/fixture",
		scope: "changed",
		suite: "unit",
		total: 0,
		checkpointSaved: false,
	});
	expect(existsSync(join(root, ".git/mutation"))).toBe(false);
});

test("an incompatible explicit standalone baseline fails with a published summary", () => {
	const baseline = join(root, "wrong-baseline.json");
	writeFileSync(baseline, "{}");
	const result = standalone("--baseline", baseline);
	expect(result.status, result.stdout + result.stderr).toBe(1);
	expect(result.stderr).toContain(
		"Baseline is incompatible with this workspace/toolchain",
	);
	expect(readSummary()).toMatchObject({
		outcome: "failed",
		baselineRestored: false,
		checkpointSaved: false,
	});
});
