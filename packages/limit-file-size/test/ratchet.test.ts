import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { baseline, check } from "../src/index.ts";
import {
	defaultBaselineFile,
	packageVersion,
	prettyBaseline,
	sized,
} from "./helpers/baseline.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

type Repository = ReturnType<typeof temporaryRepository>;

/** Checks the TypeScript files, so the baseline file itself is never measured. */
function on(repository: Repository) {
	return { root: repository.root, files: ["**/*.ts"] };
}

function baselineText(repository: Repository) {
	return fs.readFileSync(
		path.join(repository.root, defaultBaselineFile),
		"utf8",
	);
}

describe("the shrink-only baseline", packageInterfaceTests, () => {
	test("a new file over the limit without an entry fails", (t) => {
		const repository = temporaryRepository(t);
		repository.write("small.ts", sized(10, 1));
		baseline({ ...on(repository), maxCharacters: 10 });
		repository.write("large.ts", sized(11, 1));

		const result = check({ ...on(repository), maxCharacters: 10 });

		expect(result.ok).toBe(false);
		expect(result.violations).toEqual([
			{
				path: "large.ts",
				metric: "characters",
				size: 11,
				limit: 10,
				reason: "limit",
			},
		]);
	});

	test("a baselined file fails once it grows past its recorded size", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 1));
		baseline({ ...on(repository), maxCharacters: 10 });
		repository.write("large.ts", sized(16, 1));

		const result = check({ ...on(repository), maxCharacters: 10 });

		expect(result.violations).toEqual([
			{
				path: "large.ts",
				metric: "characters",
				size: 16,
				limit: 10,
				reason: "baseline",
				recorded: 15,
			},
		]);
		expect(result.tightenable).toEqual([]);
	});

	test("a baselined file at or below its recorded size passes, and the shrink can be written", (t) => {
		const repository = temporaryRepository(t);
		repository.write("same.ts", sized(15, 1));
		repository.write("shrunk.ts", sized(15, 1));
		baseline({ ...on(repository), maxCharacters: 10 });
		repository.write("shrunk.ts", sized(12, 1));
		const before = baselineText(repository);

		const result = check({ ...on(repository), maxCharacters: 10 });

		expect(result).toEqual({
			ok: true,
			checked: 2,
			violations: [],
			tightenable: [
				{ path: "shrunk.ts", metric: "characters", from: 15, to: 12 },
			],
			written: false,
			warnings: [],
		});
		expect(baselineText(repository)).toBe(before);
		expect(
			check({ ...on(repository), maxCharacters: 10, write: true }),
		).toMatchObject({ ok: true, written: true });
		expect(baselineText(repository)).toBe(
			prettyBaseline(
				packageVersion,
				["characters"],
				[
					["same.ts", [15]],
					["shrunk.ts", [12]],
				],
			),
		);
	});

	test("a raised limit loosens an entry without editing the baseline", (t) => {
		const repository = temporaryRepository(t);
		repository.write(
			defaultBaselineFile,
			prettyBaseline(
				packageVersion,
				["characters", "lines"],
				[["big.md", [11_000, 500]]],
			),
		);
		repository.write("big.md", sized(11_000, 600));
		const options = {
			...on(repository),
			maxCharacters: 10_000,
			maxLines: 1000,
			files: ["**/*.md"],
		};

		expect(check(options)).toMatchObject({
			ok: true,
			violations: [],
			tightenable: [{ path: "big.md", metric: "lines", from: 500, to: null }],
		});
		expect(check({ ...options, write: true }).written).toBe(true);
		expect(baselineText(repository)).toBe(
			prettyBaseline(
				packageVersion,
				["characters", "lines"],
				[["big.md", [11_000, null]]],
			),
		);
	});

	test("after a limit is lowered, files newly over it fail until the baseline is recreated", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", sized(15, 1));
		repository.write("b.ts", sized(8, 1));
		baseline({ ...on(repository), maxCharacters: 10 });

		expect(check({ ...on(repository), maxCharacters: 5 })).toMatchObject({
			ok: false,
			violations: [{ path: "b.ts", size: 8, limit: 5, reason: "limit" }],
		});
		expect(
			baseline({ ...on(repository), maxCharacters: 5, force: true }),
		).toEqual({
			changes: [{ path: "b.ts", metric: "characters", from: null, to: 8 }],
			written: true,
			warnings: [],
		});
		expect(check({ ...on(repository), maxCharacters: 5 }).ok).toBe(true);
	});

	test("baseline records every file over a limit, one column per configured metric", (t) => {
		const repository = temporaryRepository(t);
		repository.write("wide.ts", sized(30, 1));
		repository.write("tall.ts", sized(10, 10));
		repository.write("both.ts", sized(40, 8));
		repository.write("small.ts", sized(5, 1));

		const result = baseline({
			...on(repository),
			maxCharacters: 20,
			maxLines: 5,
		});

		expect(result).toEqual({
			changes: [
				{ path: "both.ts", metric: "characters", from: null, to: 40 },
				{ path: "both.ts", metric: "lines", from: null, to: 8 },
				{ path: "tall.ts", metric: "lines", from: null, to: 10 },
				{ path: "wide.ts", metric: "characters", from: null, to: 30 },
			],
			written: true,
			warnings: [],
		});
		expect(baselineText(repository)).toBe(
			[
				"{",
				`  "version": "${packageVersion}",`,
				'  "metrics": ["characters", "lines"],',
				'  "count": 3,',
				'  "baseline": {',
				'    "both.ts": [40, 8],',
				'    "tall.ts": [null, 10],',
				'    "wide.ts": [30, null]',
				"  }",
				"}",
				"",
			].join("\n"),
		);
	});

	test("entries are sorted by path in code-unit order", (t) => {
		const repository = temporaryRepository(t);
		const files = ["b.ts", "B.ts", "a/z.ts", "a.ts", "é.ts", "9", "10"];
		for (const file of files) repository.write(file, sized(2, 1));

		baseline({ root: repository.root, files, maxLines: 0 });

		expect(baselineText(repository)).toBe(
			prettyBaseline(
				packageVersion,
				["lines"],
				["10", "9", "B.ts", "a.ts", "a/z.ts", "b.ts", "é.ts"].map((file) => [
					file,
					[1],
				]),
			),
		);
	});

	test("baseline refuses to replace an existing baseline unless forced", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 1));
		baseline({ ...on(repository), maxCharacters: 10 });
		repository.write("large.ts", sized(20, 1));

		expect(() => baseline({ ...on(repository), maxCharacters: 10 })).toThrow(
			/already exists/,
		);
		expect(
			baseline({ ...on(repository), maxCharacters: 10, force: true }),
		).toEqual({
			changes: [{ path: "large.ts", metric: "characters", from: 15, to: 20 }],
			written: true,
			warnings: [],
		});
		expect(baselineText(repository)).toBe(
			prettyBaseline(packageVersion, ["characters"], [["large.ts", [20]]]),
		);
	});

	test("an empty baseline is still created", (t) => {
		const repository = temporaryRepository(t);
		repository.write("small.ts", sized(5, 1));

		expect(baseline({ ...on(repository), maxCharacters: 10 })).toEqual({
			changes: [],
			written: true,
			warnings: [],
		});
		expect(baselineText(repository)).toBe(
			prettyBaseline(packageVersion, ["characters"], []),
		);
	});

	test("write never raises or adds a value", (t) => {
		const repository = temporaryRepository(t);
		repository.write("grown.ts", sized(15, 1));
		baseline({ ...on(repository), maxCharacters: 10 });
		const before = baselineText(repository);
		repository.write("grown.ts", sized(18, 1));
		repository.write("new.ts", sized(12, 1));

		const result = check({
			...on(repository),
			maxCharacters: 10,
			write: true,
		});

		expect(result).toMatchObject({
			ok: false,
			tightenable: [],
			written: false,
		});
		expect(baselineText(repository)).toBe(before);
	});

	test("write leaves the file and its version alone when nothing changes", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 1));
		const recorded = prettyBaseline(
			"0.0.0",
			["characters"],
			[["large.ts", [15]]],
		);
		repository.write(defaultBaselineFile, recorded);

		const result = check({
			...on(repository),
			maxCharacters: 10,
			write: true,
		});

		expect(result.written).toBe(false);
		expect(baselineText(repository)).toBe(recorded);
	});

	test("write removes entries for files that are under every limit, gone or excluded", (t) => {
		const repository = temporaryRepository(t);
		for (const file of ["kept.ts", "fixed.ts", "gone.ts", "skip.ts"]) {
			repository.write(file, sized(15, 1));
		}
		baseline({ ...on(repository), maxCharacters: 10 });
		repository.write("fixed.ts", sized(10, 1));
		fs.rmSync(path.join(repository.root, "gone.ts"));
		const options = {
			...on(repository),
			maxCharacters: 10,
			files: ["**/*.ts", "!skip.ts"],
		};

		expect(check(options).tightenable).toEqual([
			{ path: "fixed.ts", metric: "characters", from: 15, to: null },
			{ path: "gone.ts", metric: "characters", from: 15, to: null },
			{ path: "skip.ts", metric: "characters", from: 15, to: null },
		]);
		expect(check({ ...options, write: true }).written).toBe(true);
		expect(baselineText(repository)).toBe(
			prettyBaseline(packageVersion, ["characters"], [["kept.ts", [15]]]),
		);
	});

	test("write clears the column of a metric that no longer has a limit", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 15));
		baseline({ ...on(repository), maxCharacters: 10, maxLines: 10 });

		const result = check({
			...on(repository),
			maxCharacters: 10,
			write: true,
		});

		expect(result.tightenable).toEqual([
			{ path: "large.ts", metric: "lines", from: 15, to: null },
		]);
		expect(baselineText(repository)).toBe(
			prettyBaseline(packageVersion, ["characters"], [["large.ts", [15]]]),
		);
	});

	test("check without a baseline treats it as empty and write doesn't create one", (t) => {
		const repository = temporaryRepository(t);
		repository.write("small.ts", sized(5, 1));

		expect(
			check({ ...on(repository), maxCharacters: 10, write: true }),
		).toMatchObject({ ok: true, written: false });
		expect(fs.existsSync(path.join(repository.root, ".limit-file-size"))).toBe(
			false,
		);
	});

	test("the baseline file itself is never measured", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 3));
		baseline({ root: repository.root, maxLines: 1 });

		expect(check({ root: repository.root, maxLines: 1 })).toMatchObject({
			ok: true,
			checked: 1,
		});
	});

	test("write keeps a baseline with the same entries in other formatting", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 1));
		const recorded =
			'{"version":"0.0.0",\r\n"metrics":["characters"],"count":1,\r\n"baseline":{"large.ts":[15]}}';
		repository.write(defaultBaselineFile, recorded);

		const result = check({ ...on(repository), maxCharacters: 10, write: true });

		expect(result.written).toBe(false);
		expect(baselineText(repository)).toBe(recorded);
	});

	test("write fixes a wrong count", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 1));
		const expected = prettyBaseline(
			packageVersion,
			["characters"],
			[["large.ts", [15]]],
		);
		repository.write(
			defaultBaselineFile,
			expected.replace('"count": 1', '"count": 2'),
		);

		const result = check({ ...on(repository), maxCharacters: 10, write: true });

		expect(result).toMatchObject({ tightenable: [], written: true });
		expect(baselineText(repository)).toBe(expected);
	});

	test("forcing replaces a baseline that can't be read", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 1));
		repository.write(defaultBaselineFile, "<<<<<<< ours\n{");

		const result = baseline({
			...on(repository),
			maxCharacters: 10,
			force: true,
		});

		expect(result.written).toBe(true);
		expect(baselineText(repository)).toBe(
			prettyBaseline(packageVersion, ["characters"], [["large.ts", [15]]]),
		);
	});

	test("forcing still refuses a baseline from a newer major version", (t) => {
		const repository = temporaryRepository(t);
		const major = Number(packageVersion.split(".")[0]) + 1;
		const newer = prettyBaseline(`${major}.0.0`, ["characters"], []);
		repository.write(defaultBaselineFile, newer);

		expect(() =>
			baseline({ ...on(repository), maxCharacters: 10, force: true }),
		).toThrow(/upgrade limit-file-size/);
		expect(baselineText(repository)).toBe(newer);
	});

	test("baselineFile chooses where the baseline is read and written", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(15, 1));
		const options = {
			...on(repository),
			maxCharacters: 10,
			baselineFile: "config/sizes.json",
		};

		baseline(options);

		expect(
			fs.readFileSync(path.join(repository.root, "config/sizes.json"), "utf8"),
		).toBe(
			prettyBaseline(packageVersion, ["characters"], [["large.ts", [15]]]),
		);
		expect(check(options).ok).toBe(true);
		expect(check({ ...on(repository), maxCharacters: 10 }).ok).toBe(false);
	});
});
