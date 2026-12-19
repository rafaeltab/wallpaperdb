import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { type CheckOptions, check } from "../src/index.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

type Repository = ReturnType<typeof temporaryRepository>;

/** The paths a check measures: with a zero limit, each one is a violation. */
function measuredPaths(repository: Repository, options: CheckOptions = {}) {
	return check({
		root: repository.root,
		maxLines: 0,
		...options,
	}).violations.map((violation) => violation.path);
}

function repositoryWith(
	t: Parameters<typeof temporaryRepository>[0],
	files: string[],
) {
	const repository = temporaryRepository(t);
	for (const file of files) repository.write(file, "x\n");
	return repository;
}

describe("file selection", packageInterfaceTests, () => {
	const jsonExample = [
		"a.ts",
		"b.json",
		"package.json",
		"pkg/package.json",
		"pkg/tsconfig.json",
	];

	test("the last matching pattern decides whether a file is checked", (t) => {
		const repository = repositoryWith(t, jsonExample);

		expect(
			measuredPaths(repository, {
				files: ["**", "!**/*.json", "**/package.json"],
			}),
		).toEqual(["a.ts", "package.json", "pkg/package.json"]);
	});

	test("an earlier pattern is overridden by a later one", (t) => {
		const repository = repositoryWith(t, jsonExample);

		expect(
			measuredPaths(repository, {
				files: ["**/package.json", "!**/*.json", "**"],
			}),
		).toEqual(jsonExample);
	});

	test("every listed file is checked when no patterns are given", (t) => {
		const repository = repositoryWith(t, [".env", "src/a.ts", "README.md"]);

		expect(measuredPaths(repository)).toEqual([
			".env",
			"README.md",
			"src/a.ts",
		]);
	});

	test("a file no pattern matches is not checked", (t) => {
		const repository = repositoryWith(t, ["a.ts", "b.md"]);

		expect(measuredPaths(repository, { files: ["!a.ts", "*.md"] })).toEqual([
			"b.md",
		]);
		expect(measuredPaths(repository, { files: [] })).toEqual([]);
	});

	test.for<[string, string[]]>([
		["**/*.json", ["b.json", "pkg/deep/c.json"]],
		["pkg/**", ["pkg/deep/c.json", "pkg/x.ts"]],
		["pkg/**/c.json", ["pkg/deep/c.json"]],
		["*", [".hidden", "a.ts", "b.json"]],
		["?.ts", ["a.ts"]],
		["[ab].*", ["a.ts", "b.json"]],
		["[!a].*", ["b.json"]],
		["{a.ts,pkg/**/*.json}", ["a.ts", "pkg/deep/c.json"]],
		["*.{t,j}{s,son}", ["a.ts", "b.json"]],
		["A.TS", []],
	])("the pattern %s matches exactly %j", ([pattern, expected], t) => {
		const repository = repositoryWith(t, [
			".hidden",
			"a.ts",
			"b.json",
			"pkg/x.ts",
			"pkg/deep/c.json",
		]);

		expect(measuredPaths(repository, { files: [pattern] })).toEqual(expected);
	});

	test.for([
		"+(a|b).ts",
		"@(a).ts",
		"!(a).ts",
		"a**.ts",
		"src\\*.ts",
		"[[:alpha:]].ts",
		"/a.ts",
		"src//a.ts",
		"../a.ts",
		"{a}.ts",
		"{a,b.ts",
		"a}.ts",
		"[ab.ts",
		"",
		"!",
	])("the unsupported pattern %j is a configuration error", (pattern, t) => {
		const repository = repositoryWith(t, ["a.ts"]);

		expect(() => measuredPaths(repository, { files: [pattern] })).toThrow(
			expect.objectContaining({
				name: "LimitFileSizeError",
				message: expect.stringContaining("Unsupported file pattern"),
			}),
		);
	});

	test("untracked files are checked and ignored files are not", (t) => {
		const repository = repositoryWith(t, ["tracked.ts", "untracked.ts"]);
		repository.write(".gitignore", "ignored.ts\n");
		repository.write("ignored.ts", "x\n".repeat(100));
		repository.git("add", "tracked.ts");

		expect(measuredPaths(repository)).toEqual([
			".gitignore",
			"tracked.ts",
			"untracked.ts",
		]);
	});

	test("symlinks to oversized files are not measured", (t) => {
		const repository = temporaryRepository(t);
		const outside = temporaryRepository(t);
		outside.write("large.ts", "x\n".repeat(100));
		repository.write("small.ts", "x\n");
		repository.symlink("small.ts", "tracked-link.ts");
		repository.symlink(path.join(outside.root, "large.ts"), "outside-link.ts");
		repository.git("add", "small.ts", "tracked-link.ts");

		const result = check({ root: repository.root, maxLines: 1 });

		expect(result).toMatchObject({ ok: true, checked: 1 });
	});

	test("submodules are not measured", (t) => {
		const repository = repositoryWith(t, ["a.ts"]);
		const module = repositoryWith(t, ["large.ts"]);
		module.git("add", "large.ts");
		module.git("commit", "--quiet", "-m", "module");
		repository.git(
			"-c",
			"protocol.file.allow=always",
			"submodule",
			"add",
			"--quiet",
			module.root,
			"added",
		);
		module.git(
			"clone",
			"--quiet",
			module.root,
			path.join(repository.root, "nested"),
		);

		expect(measuredPaths(repository)).toEqual([".gitmodules", "a.ts"]);
	});

	test("paths are relative to the root and checked only below it", (t) => {
		const repository = repositoryWith(t, ["top.ts", "pkg/src/a.ts"]);

		expect(
			measuredPaths(repository, {
				root: path.join(repository.root, "pkg"),
				files: ["src/*.ts"],
			}),
		).toEqual(["src/a.ts"]);
	});

	test("files deleted from the working tree are not measured", (t) => {
		const repository = repositoryWith(t, ["kept.ts", "deleted.ts"]);
		repository.git("add", ".");
		fs.rmSync(path.join(repository.root, "deleted.ts"));

		expect(measuredPaths(repository)).toEqual(["kept.ts"]);
	});
});
