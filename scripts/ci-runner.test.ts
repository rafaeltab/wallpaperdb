import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commandTests } from "./test-tags.ts";

const makefile = readFileSync(new URL("../Makefile", import.meta.url), "utf8");

function runCi(
	force: string,
	failingStage: string,
	...makeOverrides: string[]
) {
	const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-ci-test-"));
	try {
		writeFileSync(join(directory, "Makefile"), makefile);
		mkdirSync(join(directory, "scripts/lib"), { recursive: true });
		for (const name of [
			"docker-validation.ts",
			"lib/docker-queue.ts",
			"lib/errors.ts",
		]) {
			cpSync(new URL(name, import.meta.url), join(directory, "scripts", name));
		}
		writeFileSync(
			join(directory, "turbo"),
			`#!/bin/sh
stage=workspace
case "$*" in
	*test:e2e*) stage=e2e ;;
	*"run coverage"*) stage=coverage ;;
	*"run crap:validate"*) stage=crap-threshold ;;
	*"run check-crap"*) stage=crap ;;
esac
printf '%s\\t%s\\t%s\\t%s\\n' "$stage" "$*" "\${WALLPAPERDB_SUITE_SLOTS:-}" "\${WALLPAPERDB_DOCKER_SLOTS:-}" >> "$CI_TEST_LOG"
test "$stage" != "$CI_TEST_FAILURE"
`,
			{ mode: 0o700 },
		);
		const log = join(directory, "calls.log");
		writeFileSync(log, "");
		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${directory}:${process.env.PATH}`,
			MAKEFLAGS: "",
			MFLAGS: "",
			CI_OUTPUT_LOGS: undefined,
			COMPACT_OUTPUT: undefined,
			CI_TEST_LOG: log,
			DOCKER_VALIDATION_LOCK_FILE: join(directory, "host.lock"),
			DOCKER_VALIDATION_TIMEOUT: "5",
			CI_TEST_FAILURE: failingStage,
		};
		for (const variable of [
			"COVERAGE_CONCURRENCY",
			"COVERAGE_DOCKER_CONCURRENCY",
			"COVERAGE_TURBO_CONCURRENCY",
			"WALLPAPERDB_SUITE_SLOTS",
			"WALLPAPERDB_DOCKER_SLOTS",
		]) {
			delete childEnv[variable];
		}
		const result = spawnSync(
			"make",
			[
				"--no-print-directory",
				"ci",
				"SHELL=/bin/sh", // Isolate CI-stage failures from toolchain selection.
				`FORCE=${force}`,
				"CI_CONCURRENCY=4",
				`TURBO=${join(directory, "turbo")}`,
				...makeOverrides,
			],
			{
				cwd: directory,
				encoding: "utf8",
				timeout: 10_000,
				env: childEnv,
			},
		);
		if (result.error) throw result.error;
		return {
			status: result.status,
			output: `${result.stdout}${result.stderr}`,
			calls: readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => {
					const [stage, args, suiteSlots = "", dockerSlots = ""] =
						line.split("\t");
					return { stage, args, suiteSlots, dockerSlots };
				}),
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe.each(["", "1"])(
	"ci FORCE=%s failure propagation",
	commandTests,
	(force) => {
		it.each([
			{ stage: "workspace", calls: ["workspace"] },
			{ stage: "coverage", calls: ["workspace", "coverage"] },
			{
				stage: "crap-threshold",
				calls: ["workspace", "coverage", "crap-threshold"],
			},
			{
				stage: "crap",
				calls: ["workspace", "coverage", "crap-threshold", "crap"],
			},
		])(
			"stops after $stage fails and does not report success",
			({ stage, calls }) => {
				const result = runCi(force, stage);
				expect(result.status).not.toBe(0);
				expect(result.calls.map(({ stage }) => stage)).toEqual(calls);
				expect(result.output).not.toContain("All local CI checks passed");
				expect(result.output).not.toContain("Coverage report:");
			},
		);

		it("reports success only after every stage succeeds, checking CRAP without forcing coverage again", () => {
			const result = runCi(force, "none");
			expect(result.status).toBe(0);
			expect(result.calls.map(({ stage }) => stage)).toEqual([
				"workspace",
				"coverage",
				"crap-threshold",
				"crap",
			]);
			expect(result.calls.slice(2)).toEqual([
				{
					stage: "crap-threshold",
					args: "run crap:validate --filter=// --output-logs=errors-only",
					suiteSlots: "",
					dockerSlots: "",
				},
				{
					stage: "crap",
					args: "run check-crap --filter=!@wallpaperdb/scripts --filter=!@wallpaperdb/web-e2e --concurrency=1 --output-logs=errors-only",
					suiteSlots: "",
					dockerSlots: "",
				},
			]);
			expect(result.output).toMatch(/All local CI checks passed in \d+s/);
			expect(result.output).toContain("Coverage report: coverage/lcov.info");
			expect(result.output).toContain("E2E excluded");
			expect(result.output).toContain("make test-e2e");
		});
	},
);

it.each([
	{ overrides: [], mode: "errors-only" },
	{ overrides: ["CI_OUTPUT_LOGS=full"], mode: "full" },
])(
	"sets $mode output for the workspace, coverage, and CRAP stages",
	commandTests,
	({ overrides, mode }) => {
		const result = runCi("", "none", ...overrides);
		expect(result.status).toBe(0);
		expect(result.calls).toEqual([
			{
				stage: "workspace",
				args: `run build lint check-types format:check //#lint:file-size //#lint:markdown //#lint:metrics //#lint:complexity //#lint:dead-code lint:architecture //#architecture:workspaces --concurrency=4 --output-logs=${mode}`,
				suiteSlots: "",
				dockerSlots: "",
			},
			{
				stage: "coverage",
				args: `run coverage --filter=// --concurrency=12 --output-logs=${mode}`,
				suiteSlots: "2",
				dockerSlots: "1",
			},
			{
				stage: "crap-threshold",
				args: "run crap:validate --filter=// --output-logs=errors-only",
				suiteSlots: "",
				dockerSlots: "",
			},
			{
				stage: "crap",
				args: `run check-crap --filter=!@wallpaperdb/scripts --filter=!@wallpaperdb/web-e2e --concurrency=1 --output-logs=${mode}`,
				suiteSlots: "",
				dockerSlots: "",
			},
		]);
	},
);

it("serializes every CI stage when CI_CONCURRENCY=1", commandTests, () => {
	const result = runCi("", "none", "CI_CONCURRENCY=1");
	expect(result.status).toBe(0);
	expect(result.calls).toEqual([
		{
			stage: "workspace",
			args: "run build lint check-types format:check //#lint:file-size //#lint:markdown //#lint:metrics //#lint:complexity //#lint:dead-code lint:architecture //#architecture:workspaces --concurrency=1 --output-logs=errors-only",
			suiteSlots: "",
			dockerSlots: "",
		},
		{
			stage: "coverage",
			args: "run coverage --filter=// --concurrency=1 --output-logs=errors-only",
			suiteSlots: "1",
			dockerSlots: "1",
		},
		{
			stage: "crap-threshold",
			args: "run crap:validate --filter=// --output-logs=errors-only",
			suiteSlots: "",
			dockerSlots: "",
		},
		{
			stage: "crap",
			args: "run check-crap --filter=!@wallpaperdb/scripts --filter=!@wallpaperdb/web-e2e --concurrency=1 --output-logs=errors-only",
			suiteSlots: "",
			dockerSlots: "",
		},
	]);
});

it(
	"serializes the coverage stage when COVERAGE_CONCURRENCY=1",
	commandTests,
	() => {
		const result = runCi("", "none", "COVERAGE_CONCURRENCY=1");
		expect(result.status).toBe(0);
		expect(result.calls).toEqual([
			{
				stage: "workspace",
				args: "run build lint check-types format:check //#lint:file-size //#lint:markdown //#lint:metrics //#lint:complexity //#lint:dead-code lint:architecture //#architecture:workspaces --concurrency=4 --output-logs=errors-only",
				suiteSlots: "",
				dockerSlots: "",
			},
			{
				stage: "coverage",
				args: "run coverage --filter=// --concurrency=1 --output-logs=errors-only",
				suiteSlots: "1",
				dockerSlots: "1",
			},
			{
				stage: "crap-threshold",
				args: "run crap:validate --filter=// --output-logs=errors-only",
				suiteSlots: "",
				dockerSlots: "",
			},
			{
				stage: "crap",
				args: "run check-crap --filter=!@wallpaperdb/scripts --filter=!@wallpaperdb/web-e2e --concurrency=1 --output-logs=errors-only",
				suiteSlots: "",
				dockerSlots: "",
			},
		]);
	},
);
