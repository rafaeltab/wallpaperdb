import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { check } from "../src/index.ts";
import { run } from "./helpers/command.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { commandTests } from "./helpers/tags.ts";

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
			warnings: [],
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
				'  "written": false,',
				'  "warnings": []',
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
			"data.json\n  4 lines, over the limit of 3\n\nChecked 3 files: 1 violation in 1 file.\n",
		);
	});

	test("--include-ignored also checks files Git ignores", (t) => {
		const repository = repositoryWithFiles(t);
		repository.write(".gitignore", "ignored.ts\n");
		repository.write("ignored.ts", "a\nb\nc\nd\ne\n");

		const passing = run(repository.root, "--max-lines", "4");
		const failing = run(
			repository.root,
			"--max-lines",
			"4",
			"--include-ignored",
		);

		expect(passing.status).toBe(0);
		expect(failing).toMatchObject({
			status: 1,
			stdout:
				"ignored.ts\n  5 lines, over the limit of 4\n\nChecked 5 files: 1 violation in 1 file.\n",
		});
	});

	test("--ignore-invalid-paths skips a path that isn't valid UTF-8 with a warning", (t) => {
		const repository = repositoryWithFiles(t);
		fs.writeFileSync(
			Buffer.concat([
				Buffer.from(`${repository.root}${path.sep}bad`),
				Buffer.from([0xff]),
			]),
			"a\n",
		);

		const failing = run(repository.root, "--max-lines", "4");
		const passing = run(
			repository.root,
			"--max-lines",
			"4",
			"--ignore-invalid-paths",
		);

		expect(failing).toMatchObject({
			status: 2,
			stdout: "",
			stderr: "limit-file-size: bad\\xff is not a valid UTF-8 path\n",
		});
		expect(passing).toMatchObject({
			status: 0,
			stdout:
				"Warning: Skipped bad\\xff, which is not a valid UTF-8 path\nChecked 3 files: no violations.\n",
		});
	});

	test("patterns that match no file warn and exit 0", (t) => {
		const repository = repositoryWithFiles(t);

		const result = run(repository.root, "--max-lines", "1", "!**");

		expect(result).toMatchObject({
			status: 0,
			stdout:
				'Warning: No files match the patterns ["!**"]\nChecked 0 files: no violations.\n',
		});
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
			"a value for a switch",
			["--max-lines", "1", "--include-ignored=yes"],
			/--include-ignored doesn't take a value/,
		],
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
