import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runCli } from "../src/cli.ts";
import { fixture, validGraph } from "./helpers/fixtures.ts";
import { serviceCompositionTests } from "./helpers/tags.ts";

test(
	"a workspace script finds the repository root above its own directory",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		const result = runCli(
			["apps/example"],
			path.join(project.root, "apps/example"),
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/^example architecture:/);
	},
);

test(
	"the command line rejects missing or extra arguments with its usage",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		for (const args of [[], ["apps/example", "--workspaces"]]) {
			const result = runCli(args, project.root);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toMatch(/^Usage: wallpaperdb-check-architecture/);
		}
	},
);

test(
	"the command line fails outside a pnpm workspace",
	serviceCompositionTests,
	(t) => {
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), "architecture-cli-"));
		t.onTestFinished(() =>
			fs.rmSync(outside, { recursive: true, force: true }),
		);
		const result = runCli(["apps/example"], outside);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toBe(
			`No pnpm-workspace.yaml found at or above ${outside}`,
		);
	},
);
