import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { baseline, check } from "../src/index.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

type Repository = ReturnType<typeof temporaryRepository>;

function invalidName(repository: Repository, suffix: string) {
	return Buffer.concat([
		Buffer.from(`${repository.root}${path.sep}bad`),
		Buffer.from([0xff]),
		Buffer.from(suffix),
	]);
}

function writeInvalidName(repository: Repository, suffix: string) {
	fs.writeFileSync(invalidName(repository, suffix), "x\n");
}

describe("listed paths", packageInterfaceTests, () => {
	test("an oversized ignored file is checked only when ignored files are included", (t) => {
		const repository = temporaryRepository(t);
		repository.write(".gitignore", "ignored.ts\n");
		repository.write("ignored.ts", "x\n".repeat(3));

		expect(check({ root: repository.root, maxLines: 2 })).toMatchObject({
			ok: true,
			checked: 1,
		});
		expect(
			check({ root: repository.root, maxLines: 2, includeIgnored: true }),
		).toMatchObject({
			ok: false,
			checked: 2,
			violations: [{ path: "ignored.ts", metric: "lines", size: 3 }],
		});
	});

	test("a checked path that isn't valid UTF-8 is an error naming the escaped path", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", "x\n");
		writeInvalidName(repository, ".ts");

		expect(() => check({ root: repository.root, maxLines: 1 })).toThrow(
			expect.objectContaining({
				name: "LimitFileSizeError",
				message: "bad\\xff.ts is not a valid UTF-8 path",
			}),
		);
	});

	test("a path that isn't valid UTF-8 is skipped with a warning when invalid paths are ignored", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", "x\n");
		writeInvalidName(repository, ".ts");

		expect(
			check({ root: repository.root, maxLines: 1, ignoreInvalidPaths: true }),
		).toMatchObject({
			ok: true,
			checked: 1,
			warnings: ["Skipped bad\\xff.ts, which is not a valid UTF-8 path"],
		});
	});

	test("an untracked symlink whose name isn't valid UTF-8 is skipped", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", "x\n");
		fs.symlinkSync("a.ts", invalidName(repository, ".ts"));

		expect(check({ root: repository.root, maxLines: 1 })).toMatchObject({
			ok: true,
			checked: 1,
			warnings: [],
		});
	});

	test("a path that isn't valid UTF-8 is not an error when the patterns exclude it", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", "x\n");
		writeInvalidName(repository, ".bin");

		expect(
			check({ root: repository.root, maxLines: 1, files: ["**", "!*.bin"] }),
		).toMatchObject({ ok: true, checked: 1, warnings: [] });
	});

	test.for<[string, string[], string]>([
		[
			"a pattern with a typo",
			["**/*.tss"],
			'No files match the patterns ["**/*.tss"]',
		],
		[
			"only exclusions",
			["!**/*.json"],
			'No files match the patterns ["!**/*.json"]',
		],
		["no patterns", [], "No files match the patterns []"],
	])(
		"%s matching no file is a warning, not a failure",
		([, files, warning], t) => {
			const repository = temporaryRepository(t);
			repository.write("a.ts", "x\n".repeat(3));

			expect(check({ root: repository.root, maxLines: 1, files })).toEqual({
				ok: true,
				checked: 0,
				violations: [],
				tightenable: [],
				written: false,
				warnings: [warning],
			});
		},
	);

	test("a path starting with a byte order mark keeps it", (t) => {
		const repository = temporaryRepository(t);
		repository.write("\uFEFFbig.ts", "x\n".repeat(3));
		repository.write("big.ts", "x\n");

		expect(check({ root: repository.root, maxLines: 2 })).toMatchObject({
			checked: 2,
			violations: [{ path: "\uFEFFbig.ts", size: 3 }],
		});
	});

	test("an empty repository is a warning, not a failure", (t) => {
		const repository = temporaryRepository(t);

		expect(check({ root: repository.root, maxLines: 1 })).toMatchObject({
			ok: true,
			checked: 0,
			warnings: ['No files match the patterns ["**"]'],
		});
	});

	test("baseline reports the paths it skips and patterns that match nothing", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", "x\n".repeat(3));
		writeInvalidName(repository, ".ts");

		expect(
			baseline({
				root: repository.root,
				maxLines: 1,
				ignoreInvalidPaths: true,
			}).warnings,
		).toEqual(["Skipped bad\\xff.ts, which is not a valid UTF-8 path"]);
		expect(
			baseline({
				root: repository.root,
				maxLines: 1,
				files: ["*.tss"],
				force: true,
			}).warnings,
		).toEqual(['No files match the patterns ["*.tss"]']);
	});
});
