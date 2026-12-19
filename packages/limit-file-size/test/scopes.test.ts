import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { baseline, check, LimitFileSizeError } from "../src/index.ts";
import {
	defaultBaselineFile,
	packageVersion,
	prettyBaseline,
	sized,
} from "./helpers/baseline.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

type Repository = ReturnType<typeof temporaryRepository>;

/** Checks the TypeScript files with a 10-character limit. */
function on(repository: Repository) {
	return { root: repository.root, files: ["**/*.ts"], maxCharacters: 10 };
}

function commit(repository: Repository, message: string) {
	repository.git("add", "--all");
	repository.git("commit", "--quiet", "-m", message);
}

/** A committed baseline recording `kept.ts` and `shrunk.ts` at 15 characters. */
function baselined(t: Parameters<typeof temporaryRepository>[0]) {
	const repository = temporaryRepository(t);
	repository.write("kept.ts", sized(15, 1));
	repository.write("shrunk.ts", sized(15, 1));
	baseline(on(repository));
	commit(repository, "baseline");
	return repository;
}

function staged(repository: Repository, file: string) {
	return repository.git("show", `:${file}`);
}

const expectedBaseline = (shrunk: number) =>
	prettyBaseline(
		packageVersion,
		["characters"],
		[
			["kept.ts", [15]],
			["shrunk.ts", [shrunk]],
		],
	);

describe("the staged scope", packageInterfaceTests, () => {
	test("measures the staged contents of staged files only", (t) => {
		const repository = temporaryRepository(t);
		repository.write("committed.ts", sized(11, 1));
		commit(repository, "initial");
		repository.write("over-when-staged.ts", sized(11, 1));
		repository.write("under-when-staged.ts", sized(10, 1));
		repository.git("add", "over-when-staged.ts", "under-when-staged.ts");
		repository.write("over-when-staged.ts", sized(10, 1));
		repository.write("under-when-staged.ts", sized(11, 1));
		repository.write("untracked.ts", sized(11, 1));

		const result = check({ ...on(repository), scope: "staged" });

		expect(result).toEqual({
			ok: false,
			checked: 2,
			violations: [
				{
					path: "over-when-staged.ts",
					metric: "characters",
					size: 11,
					limit: 10,
					reason: "limit",
				},
			],
			tightenable: [],
			written: false,
			warnings: [],
		});
	});

	test("measures staged files larger than any read chunk", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", sized(150_000, 2_000));
		repository.write("b.ts", sized(70_001, 1));
		repository.git("add", "a.ts", "b.ts");

		const result = check({ ...on(repository), maxLines: 1, scope: "staged" });

		expect(
			result.violations.map(({ path, metric, size }) => [path, metric, size]),
		).toEqual([
			["a.ts", "characters", 150_000],
			["a.ts", "lines", 2_000],
			["b.ts", "characters", 70_001],
		]);
	});

	test("a staged symlink is not measured", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(11, 1));
		repository.symlink("large.ts", "link.ts");
		repository.git("add", "link.ts");

		expect(check({ ...on(repository), scope: "staged" })).toMatchObject({
			ok: true,
			checked: 0,
		});
	});

	test("with write, stages the tightened baseline and leaves other entries alone", (t) => {
		const repository = baselined(t);
		repository.write("shrunk.ts", sized(12, 1));
		repository.git("add", "shrunk.ts");
		// Shrunk in the working tree only, so outside the staged scope.
		repository.write("kept.ts", sized(11, 1));

		const result = check({ ...on(repository), scope: "staged", write: true });

		expect(result).toMatchObject({
			ok: true,
			checked: 1,
			tightenable: [
				{ path: "shrunk.ts", metric: "characters", from: 15, to: 12 },
			],
			written: true,
		});
		expect(staged(repository, defaultBaselineFile)).toBe(expectedBaseline(12));
	});

	test("with write in a partial commit's hook, the commit and the index both get the tightened baseline", (t) => {
		const repository = baselined(t);
		const index = path.join(import.meta.dirname, "../src/index.ts");
		const options = JSON.stringify({
			...on(repository),
			scope: "staged",
			write: true,
		});
		fs.chmodSync(
			repository.write(
				".git/hooks/pre-commit",
				`#!/bin/sh\nexec "${process.execPath}" --input-type=module -e 'import { check } from ${JSON.stringify(index)}; check(${options});'\n`,
			),
			0o755,
		);
		repository.write("shrunk.ts", sized(12, 1));

		repository.git("commit", "--quiet", "-m", "shrink", "shrunk.ts");

		expect(repository.git("show", `HEAD:${defaultBaselineFile}`)).toBe(
			expectedBaseline(12),
		);
		expect(staged(repository, defaultBaselineFile)).toBe(expectedBaseline(12));
		expect(repository.git("status", "--porcelain")).toBe("");
	});

	test("with write and another index, leaves a lock held on the real index alone", (t) => {
		const repository = baselined(t);
		const gitDirectory = path.join(repository.root, ".git");
		const otherIndex = path.join(gitDirectory, "other-index");
		const lock = path.join(gitDirectory, "index.lock");
		fs.copyFileSync(path.join(gitDirectory, "index"), otherIndex);
		fs.copyFileSync(path.join(gitDirectory, "index"), lock);
		const held = fs.readFileSync(lock);
		vi.stubEnv("GIT_INDEX_FILE", otherIndex);
		t.onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		repository.write("shrunk.ts", sized(12, 1));
		execFileSync("git", ["add", "shrunk.ts"], { cwd: repository.root });

		const result = check({ ...on(repository), scope: "staged", write: true });

		expect(result.written).toBe(true);
		expect(fs.readFileSync(lock)).toEqual(held);
	});

	test("with write, refuses to write a baseline that has unstaged changes", (t) => {
		const repository = baselined(t);
		repository.write("shrunk.ts", sized(12, 1));
		repository.git("add", "shrunk.ts");
		const edited = `${expectedBaseline(15)}\n`;
		repository.write(defaultBaselineFile, edited);

		expect(() =>
			check({ ...on(repository), scope: "staged", write: true }),
		).toThrow(LimitFileSizeError);
		expect(
			fs.readFileSync(path.join(repository.root, defaultBaselineFile), "utf8"),
		).toBe(edited);
		expect(repository.git("diff", "--cached", "--name-only")).toBe(
			"shrunk.ts\n",
		);
	});

	test("judges staged files against the staged baseline", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 1));
		repository.git("add", "large.ts");
		repository.write(
			defaultBaselineFile,
			prettyBaseline(packageVersion, ["characters"], [["large.ts", [15]]]),
		);

		const result = check({ ...on(repository), scope: "staged" });

		expect(result.violations).toEqual([
			{
				path: "large.ts",
				metric: "characters",
				size: 15,
				limit: 10,
				reason: "limit",
			},
		]);
	});

	test("with write, refuses a baseline with unstaged changes even when nothing needs tightening", (t) => {
		const repository = baselined(t);
		repository.write("small.ts", sized(1, 1));
		repository.git("add", "small.ts");
		repository.write(defaultBaselineFile, `${expectedBaseline(15)}\n`);

		expect(() =>
			check({ ...on(repository), scope: "staged", write: true }),
		).toThrow(LimitFileSizeError);
	});

	test("a staged path that isn't valid UTF-8 is an error, or skipped with a warning", (t) => {
		const repository = temporaryRepository(t);
		fs.writeFileSync(
			Buffer.concat([
				Buffer.from(`${repository.root}${path.sep}bad`),
				Buffer.from([0xff, ...Buffer.from(".ts")]),
			]),
			sized(11, 1),
		);
		repository.git("add", "--all");
		const options = { ...on(repository), scope: "staged" } as const;

		expect(() => check(options)).toThrow(
			expect.objectContaining({
				name: "LimitFileSizeError",
				message: "bad\\xff.ts is not a valid UTF-8 path",
			}),
		);
		expect(check({ ...options, ignoreInvalidPaths: true })).toMatchObject({
			ok: true,
			checked: 0,
			warnings: ["Skipped bad\\xff.ts, which is not a valid UTF-8 path"],
		});
	});
});

describe("the since scope", packageInterfaceTests, () => {
	/** `main` with an oversized file, and a `feature` branch off it. */
	function branched(t: Parameters<typeof temporaryRepository>[0]) {
		const repository = temporaryRepository(t);
		repository.write("on-main.ts", sized(11, 1));
		repository.write("edited.ts", sized(1, 1));
		commit(repository, "main");
		repository.git("switch", "--quiet", "--create", "feature");
		return repository;
	}

	test("checks files changed since the merge-base, including uncommitted edits", (t) => {
		const repository = branched(t);
		repository.write("committed.ts", sized(11, 1));
		commit(repository, "feature");
		repository.git("switch", "--quiet", "main");
		repository.write("after-branching.ts", sized(1, 1));
		commit(repository, "main moves on");
		repository.git("switch", "--quiet", "feature");
		repository.write("edited.ts", sized(12, 1));
		repository.write("untracked.ts", sized(13, 1));

		const result = check({ ...on(repository), scope: { since: "main" } });

		expect(result.checked).toBe(3);
		expect(result.violations.map(({ path, size }) => [path, size])).toEqual([
			["committed.ts", 11],
			["edited.ts", 12],
			["untracked.ts", 13],
		]);
	});

	test("never reports or writes entries for files outside the scope", (t) => {
		const repository = baselined(t);
		repository.write("kept.ts", sized(11, 1));
		commit(repository, "shrink on main");
		repository.git("switch", "--quiet", "--create", "feature");
		repository.write("shrunk.ts", sized(12, 1));
		const options = { ...on(repository), scope: { since: "main" } };

		expect(check(options).tightenable).toEqual([
			{ path: "shrunk.ts", metric: "characters", from: 15, to: 12 },
		]);
		expect(check({ ...options, write: true }).written).toBe(true);
		expect(
			fs.readFileSync(path.join(repository.root, defaultBaselineFile), "utf8"),
		).toBe(expectedBaseline(12));
	});

	test("a ref that can't be resolved is an error", (t) => {
		const repository = branched(t);

		expect(() =>
			check({ ...on(repository), scope: { since: "missing" } }),
		).toThrow(LimitFileSizeError);
	});
});

test.each([
	["an unknown scope", "everything"],
	["a since scope without a ref", { since: "" }],
	["a since ref that looks like an option", { since: "--all" }],
])("rejects %s", packageInterfaceTests, (_name, scope) => {
	expect(() => check({ maxCharacters: 10, scope: scope as "all" })).toThrow(
		LimitFileSizeError,
	);
});
