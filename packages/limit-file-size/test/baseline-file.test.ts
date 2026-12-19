import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { check, LimitFileSizeError } from "../src/index.ts";
import {
	defaultBaselineFile,
	packageVersion,
	prettyBaseline,
	sized,
} from "./helpers/baseline.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

type Repository = ReturnType<typeof temporaryRepository>;

/** Checks the TypeScript files against limits of ten characters and ten lines. */
function checkAtTen(repository: Repository, recorded: unknown) {
	repository.write(
		defaultBaselineFile,
		typeof recorded === "string" ? recorded : JSON.stringify(recorded),
	);
	return check({
		root: repository.root,
		files: ["**/*.ts"],
		maxCharacters: 10,
		maxLines: 10,
	});
}

const nextMajor = `${Number(packageVersion.split(".")[0]) + 1}.0.0`;

describe("reading the baseline", packageInterfaceTests, () => {
	test("columns are matched to metrics by name", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(20, 20));

		const result = checkAtTen(repository, {
			version: packageVersion,
			metrics: ["lines", "characters"],
			count: 1,
			baseline: { "large.ts": [20, 20] },
		});

		expect(result).toMatchObject({ ok: true, violations: [], warnings: [] });
	});

	test("a missing column and a short array read as no exception", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", sized(20, 20));
		repository.write("b.ts", sized(20, 20));

		const result = checkAtTen(repository, {
			version: packageVersion,
			metrics: ["characters"],
			count: 2,
			baseline: { "a.ts": [20], "b.ts": [] },
		});

		expect(result.violations).toEqual([
			{ path: "a.ts", metric: "lines", size: 20, limit: 10, reason: "limit" },
			{
				path: "b.ts",
				metric: "characters",
				size: 20,
				limit: 10,
				reason: "limit",
			},
			{ path: "b.ts", metric: "lines", size: 20, limit: 10, reason: "limit" },
		]);
	});

	test("a wrong count is only a warning", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(20, 20));

		const result = checkAtTen(
			repository,
			prettyBaseline(
				packageVersion,
				["characters", "lines"],
				[["large.ts", [20, 20]]],
			).replace('"count": 1', '"count": 3'),
		);

		expect(result).toMatchObject({ ok: true, violations: [] });
		expect(result.warnings).toEqual([
			expect.stringMatching(/count is 3 but it has 1 entry/),
		]);
	});

	test("a baseline from an older version is read", (t) => {
		const repository = temporaryRepository(t);
		repository.write("large.ts", sized(20, 20));

		const result = checkAtTen(
			repository,
			prettyBaseline(
				"0.0.0",
				["characters", "lines"],
				[["large.ts", [20, 20]]],
			),
		);

		expect(result).toMatchObject({ ok: true, warnings: [] });
	});

	test("a baseline from an older version is saved in the current format on the next write", (t) => {
		const repository = temporaryRepository(t);
		repository.write("b.ts", sized(20, 20));
		repository.write("a.ts", sized(15, 1));
		repository.write(
			defaultBaselineFile,
			'{"version":"0.0.0","metrics":["characters","lines"],"count":2,"baseline":{"b.ts":[20,20],"a.ts":[16,1]}}',
		);

		const result = check({
			root: repository.root,
			files: ["**/*.ts"],
			maxCharacters: 10,
			maxLines: 10,
			write: true,
		});

		expect(result.written).toBe(true);
		expect(
			fs.readFileSync(path.join(repository.root, defaultBaselineFile), "utf8"),
		).toBe(
			prettyBaseline(
				packageVersion,
				["characters", "lines"],
				[
					["a.ts", [15, null]],
					["b.ts", [20, 20]],
				],
			),
		);
	});

	test.for<[string, unknown, RegExp]>([
		[
			"a newer major version",
			{ version: nextMajor, metrics: [], count: 0, baseline: {} },
			new RegExp(`written by limit-file-size ${nextMajor}.*upgrade`),
		],
		["text that isn't JSON", "{", /must be a JSON object/],
		["a list", [], /must be a JSON object/],
		[
			"a version that isn't one",
			{ version: "next", metrics: [], count: 0, baseline: {} },
			/version/,
		],
		[
			"metrics that aren't names",
			{ version: packageVersion, metrics: [1], count: 0, baseline: {} },
			/metrics/,
		],
		[
			"entries that aren't an object",
			{ version: packageVersion, metrics: [], count: 0, baseline: [] },
			/baseline/,
		],
		[
			"an entry that isn't a list",
			{ version: packageVersion, metrics: [], count: 1, baseline: { a: 1 } },
			/"a"/,
		],
		[
			"a value that isn't a size",
			{
				version: packageVersion,
				metrics: ["lines"],
				count: 1,
				baseline: { a: [-1] },
			},
			/"a"/,
		],
	])("%s is a baseline-format error", ([, recorded, message], t) => {
		const repository = temporaryRepository(t);

		expect(() => checkAtTen(repository, recorded)).toThrow(LimitFileSizeError);
		expect(() => checkAtTen(repository, recorded)).toThrow(message);
	});
});
