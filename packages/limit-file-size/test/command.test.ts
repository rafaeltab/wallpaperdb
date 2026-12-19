import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { check } from "../src/index.ts";
import { gitEnvironment, temporaryRepository } from "./helpers/repository.ts";
import { commandTests } from "./helpers/tags.ts";

const executable = path.join(import.meta.dirname, "../bin/limit-file-size.ts");

function run(cwd: string, ...args: string[]) {
	const result = spawnSync(process.execPath, [executable, ...args], {
		cwd,
		env: gitEnvironment,
		encoding: "utf8",
		timeout: 30_000,
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

function repositoryWithFiles(t: Parameters<typeof temporaryRepository>[0]) {
	const repository = temporaryRepository(t);
	repository.write("short.ts", "a\n");
	repository.write("long.ts", "a\nb\nc\n");
	repository.write("data.json", "a\nb\nc\nd\n");
	return repository;
}

describe("limit-file-size", commandTests, () => {
	test("exits 0 and reports the check result when no file is over a limit", (t) => {
		const repository = repositoryWithFiles(t);

		const result = run(
			repository.root,
			"--max-lines",
			"4",
			"--reporter",
			"json",
		);

		expect(result.status).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual(
			check({ root: repository.root, maxLines: 4 }),
		);
	});

	test("exits 1 and reports each file over a limit", (t) => {
		const repository = repositoryWithFiles(t);

		const result = run(
			repository.root,
			"check",
			"--max-lines=2",
			"--max-characters=7",
			"--reporter=json",
		);

		expect(result.status).toBe(1);
		expect(JSON.parse(result.stdout)).toEqual({
			ok: false,
			checked: 3,
			violations: [
				// data.json holds "a\nb\nc\nd\n" and long.ts "a\nb\nc\n".
				{
					path: "data.json",
					metric: "characters",
					size: 8,
					limit: 7,
					reason: "limit",
				},
				{
					path: "data.json",
					metric: "lines",
					size: 4,
					limit: 2,
					reason: "limit",
				},
				{
					path: "long.ts",
					metric: "lines",
					size: 3,
					limit: 2,
					reason: "limit",
				},
			],
			tightenable: [],
			written: false,
		});
		expect(JSON.parse(result.stdout)).toEqual(
			check({ root: repository.root, maxLines: 2, maxCharacters: 7 }),
		);
	});

	test("checks only the files the positional patterns select", (t) => {
		const repository = repositoryWithFiles(t);

		const result = run(
			repository.root,
			"--max-lines",
			"1",
			"--reporter",
			"json",
			"**",
			"!**/*.json",
		);

		expect(result.status).toBe(1);
		expect(JSON.parse(result.stdout)).toMatchObject({
			checked: 2,
			violations: [{ path: "long.ts", metric: "lines", size: 3, limit: 1 }],
		});
	});

	test("treats every argument after -- as a pattern", (t) => {
		const repository = repositoryWithFiles(t);
		repository.write("-dash.ts", "a\nb\n");

		const result = run(
			repository.root,
			"--max-lines",
			"1",
			"--reporter",
			"json",
			"--",
			"-dash.ts",
		);

		expect(JSON.parse(result.stdout)).toMatchObject({
			checked: 1,
			violations: [{ path: "-dash.ts" }],
		});
	});

	test("resolves --root against the working directory", (t) => {
		const repository = repositoryWithFiles(t);
		repository.write("pkg/large.ts", "a\nb\nc\n");

		const result = run(
			repository.root,
			"--root",
			"pkg",
			"--max-lines",
			"2",
			"--reporter",
			"json",
		);

		expect(JSON.parse(result.stdout)).toMatchObject({
			checked: 1,
			violations: [{ path: "large.ts" }],
		});
	});

	test("json-pretty prints the result with two-space indentation", (t) => {
		const repository = repositoryWithFiles(t);

		const result = run(
			repository.root,
			"--max-lines",
			"4",
			"--reporter",
			"json-pretty",
		);

		expect(result.stdout).toBe(
			[
				"{",
				'  "ok": true,',
				'  "checked": 3,',
				'  "violations": [],',
				'  "tightenable": [],',
				'  "written": false',
				"}",
				"",
			].join("\n"),
		);
	});

	test("the default reporter names each violation and summarises the check", (t) => {
		const repository = repositoryWithFiles(t);

		const result = run(repository.root, "--max-lines", "3");

		expect(result.status).toBe(1);
		expect(result.stdout).toBe(
			"data.json: 4 lines, over the limit of 3\nChecked 3 files: 1 over a limit.\n",
		);
	});

	test.for<[string, string[], RegExp]>([
		[
			"an unknown option",
			["--max-lines", "1", "--bogus"],
			/Unknown option --bogus/,
		],
		["a missing value", ["--max-lines"], /--max-lines needs a value/],
		["an empty value", ["--max-lines="], /--max-lines needs a value/],
		[
			"a limit that isn't a number",
			["--max-lines", "ten"],
			/--max-lines must be/,
		],
		["no limit", ["**"], /Set maxCharacters, maxLines or both/],
		[
			"an unknown reporter",
			["--max-lines", "1", "--reporter", "xml"],
			/--reporter/,
		],
		[
			"an extglob pattern",
			["--max-lines", "1", "+(a|b).ts"],
			/Unsupported file pattern/,
		],
	])("exits 2 for %s", ([, args, message], t) => {
		const repository = repositoryWithFiles(t);

		const result = run(repository.root, ...args);

		expect(result).toMatchObject({ status: 2, stdout: "" });
		expect(result.stderr).toMatch(message);
	});

	test("exits 2 outside a Git repository", (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "limit-file-size-"));
		t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));

		const result = run(root, "--max-lines", "1");

		expect(result).toMatchObject({ status: 2, stdout: "" });
		expect(result.stderr).toMatch(/git ls-files failed/);
	});
});
