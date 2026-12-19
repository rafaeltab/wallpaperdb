import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
	defaultBaselineFile,
	packageVersion,
	prettyBaseline,
	sized,
} from "./helpers/baseline.ts";
import { run } from "./helpers/command.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { commandTests } from "./helpers/tags.ts";

type Repository = ReturnType<typeof temporaryRepository>;

function read(repository: Repository, file = defaultBaselineFile) {
	return fs.readFileSync(path.join(repository.root, file), "utf8");
}

/** Fifteen characters, over the limit of ten that `tenCharacters` sets. */
function repositoryWithLargeFile(t: Parameters<typeof temporaryRepository>[0]) {
	const repository = temporaryRepository(t);
	repository.write("large.ts", sized(15, 1));
	return repository;
}

const tenCharacters = [
	"--max-characters",
	"10",
	"--reporter",
	"json",
	"**/*.ts",
];

describe("limit-file-size baseline create", commandTests, () => {
	test("exits 0 and records every file over a limit", (t) => {
		const repository = repositoryWithLargeFile(t);

		const result = run(repository.root, "baseline", "create", ...tenCharacters);

		expect(result.status).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			changes: [{ path: "large.ts", metric: "characters", from: null, to: 15 }],
			written: true,
			warnings: [],
		});
		expect(read(repository)).toBe(
			prettyBaseline(packageVersion, ["characters"], [["large.ts", [15]]]),
		);
	});

	test("exits 2 when the baseline exists, and --force rewrites it", (t) => {
		const repository = repositoryWithLargeFile(t);
		run(repository.root, "baseline", "create", ...tenCharacters);
		repository.write("large.ts", sized(20, 1));

		const refused = run(
			repository.root,
			"baseline",
			"create",
			...tenCharacters,
		);
		const forced = run(
			repository.root,
			"baseline",
			"create",
			"--force",
			...tenCharacters,
		);

		expect(refused).toMatchObject({ status: 2, stdout: "" });
		expect(refused.stderr).toMatch(/already exists; use --force/);
		expect(forced.status).toBe(0);
		expect(JSON.parse(forced.stdout)).toMatchObject({ written: true });
	});

	test("--baseline-file chooses the file, in both forms", (t) => {
		const repository = repositoryWithLargeFile(t);

		run(
			repository.root,
			"baseline",
			"create",
			"--baseline-file",
			"a.json",
			...tenCharacters,
		);
		run(
			repository.root,
			"baseline",
			"create",
			"--baseline-file=b.json",
			...tenCharacters,
		);

		const expected = prettyBaseline(
			packageVersion,
			["characters"],
			[["large.ts", [15]]],
		);
		expect(read(repository, "a.json")).toBe(expected);
		expect(read(repository, "b.json")).toBe(expected);
		expect(
			JSON.parse(
				run(repository.root, "--baseline-file=a.json", ...tenCharacters).stdout,
			),
		).toMatchObject({ ok: true });
	});

	test("the default reporter says where it wrote the baseline", (t) => {
		const repository = repositoryWithLargeFile(t);

		const result = run(
			repository.root,
			"baseline",
			"create",
			"--max-characters=10",
			"**/*.ts",
		);

		expect(result.stdout).toBe(
			`Wrote ${defaultBaselineFile} with 1 changed value.\n`,
		);
	});

	test("the default reporter says when a forced baseline is unchanged", (t) => {
		const repository = repositoryWithLargeFile(t);
		run(repository.root, "baseline", "create", ...tenCharacters);

		const result = run(
			repository.root,
			"baseline",
			"create",
			"--force",
			"--max-characters=10",
			"**/*.ts",
		);

		expect(result.stdout).toBe(
			`${defaultBaselineFile} is already up to date.\n`,
		);
	});

	test.for<[string, string[], RegExp]>([
		["a missing subcommand", ["baseline"], /use baseline create/],
		["an unknown subcommand", ["baseline", "drop"], /use baseline create/],
		["--write", ["baseline", "create", "--write"], /Unknown option --write/],
		[
			"a value for --force",
			["baseline", "create", "--force=yes"],
			/--force doesn't take a value/,
		],
	])("exits 2 for %s", ([, args, message], t) => {
		const repository = repositoryWithLargeFile(t);

		const result = run(repository.root, ...args, "--max-characters=10");

		expect(result).toMatchObject({ status: 2, stdout: "" });
		expect(result.stderr).toMatch(message);
	});
});

describe("limit-file-size check --write", commandTests, () => {
	test("applies the tightenable entries and still exits 0", (t) => {
		const repository = repositoryWithLargeFile(t);
		run(repository.root, "baseline", "create", ...tenCharacters);
		repository.write("large.ts", sized(12, 1));

		const planned = run(repository.root, ...tenCharacters);
		const applied = run(repository.root, "check", "--write", ...tenCharacters);

		const change = { path: "large.ts", metric: "characters", from: 15, to: 12 };
		expect(planned.status).toBe(0);
		expect(JSON.parse(planned.stdout)).toMatchObject({
			tightenable: [change],
			written: false,
		});
		expect(applied.status).toBe(0);
		expect(JSON.parse(applied.stdout)).toMatchObject({
			tightenable: [change],
			written: true,
		});
		expect(read(repository)).toBe(
			prettyBaseline(packageVersion, ["characters"], [["large.ts", [12]]]),
		);
	});

	test("the default reporter says what --write can tighten, and what it tightened", (t) => {
		const repository = repositoryWithLargeFile(t);
		run(repository.root, "baseline", "create", ...tenCharacters);
		repository.write("large.ts", sized(12, 1));
		const args = ["--max-characters=10", "**/*.ts"];

		const planned = run(repository.root, ...args);
		const applied = run(repository.root, "--write", ...args);

		expect(planned.stdout).toBe(
			"1 baseline value can be tightened; run again with --write: limit-file-size --write --max-characters=10 '**/*.ts'\nChecked 1 file: no violations.\n",
		);
		expect(applied.stdout).toBe(
			"Wrote the baseline, tightening 1 baseline value.\nChecked 1 file: no violations.\n",
		);
	});

	test("exits 1 for a file over its baseline", (t) => {
		const repository = repositoryWithLargeFile(t);
		run(repository.root, "baseline", "create", ...tenCharacters);
		repository.write("large.ts", sized(16, 1));

		const result = run(repository.root, "--max-characters=10", "**/*.ts");

		expect(result.status).toBe(1);
		expect(result.stdout).toBe(
			"large.ts\n  16 characters, over its baseline of 15\n\nChecked 1 file: 1 violation in 1 file.\n",
		);
	});

	test("exits 2 for a baseline from a newer major version", (t) => {
		const repository = repositoryWithLargeFile(t);
		const major = Number(packageVersion.split(".")[0]) + 1;
		repository.write(
			defaultBaselineFile,
			prettyBaseline(`${major}.0.0`, ["characters"], []),
		);

		const result = run(repository.root, ...tenCharacters);

		expect(result).toMatchObject({ status: 2, stdout: "" });
		expect(result.stderr).toMatch(/upgrade limit-file-size/);
	});

	test("exits 2 for a value given to --write", (t) => {
		const repository = repositoryWithLargeFile(t);

		const result = run(repository.root, "--write=true", ...tenCharacters);

		expect(result.status).toBe(2);
		expect(result.stderr).toMatch(/--write doesn't take a value/);
	});

	test("prints warnings before the result", (t) => {
		const repository = repositoryWithLargeFile(t);

		const result = run(
			repository.root,
			"baseline",
			"create",
			"--max-characters",
			"10",
			"--include-ignored",
			"*.tss",
		);

		expect(result).toMatchObject({
			status: 0,
			stdout:
				'Warning: No files match the patterns ["*.tss"]\nWrote .limit-file-size/baseline.json with 0 changed values.\n',
		});
	});
});
