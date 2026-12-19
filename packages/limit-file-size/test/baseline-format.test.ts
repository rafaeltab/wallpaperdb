import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
	type Baseline,
	type BaselineFormat,
	baseline,
	check,
	LimitFileSizeError,
} from "../src/index.ts";
import {
	defaultBaselineFile,
	packageVersion,
	sized,
} from "./helpers/baseline.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

type Repository = ReturnType<typeof temporaryRepository>;

const limits = { files: ["*.ts"], maxCharacters: 10, maxLines: 2 };

function baselineText(repository: Repository) {
	return fs.readFileSync(
		path.join(repository.root, defaultBaselineFile),
		"utf8",
	);
}

describe("baseline formats", packageInterfaceTests, () => {
	test("compact writes the baseline on a single line", (t) => {
		const repository = temporaryRepository(t);

		repository.write("b.ts", sized(11, 1));
		repository.write("a.ts", sized(12, 3));
		baseline({ root: repository.root, ...limits, baselineFormat: "compact" });

		expect(baselineText(repository)).toBe(
			`{"version":"${packageVersion}","metrics":["characters","lines"],"count":2,"baseline":{"a.ts":[12,3],"b.ts":[11,null]}}\n`,
		);
	});

	test("a custom formatter gets the baseline object and its output is written as given", (t) => {
		const repository = temporaryRepository(t);
		const received: Baseline[] = [];

		repository.write("b.ts", sized(11, 1));
		repository.write("a.ts", sized(12, 3));
		baseline({
			root: repository.root,
			...limits,
			baselineFormat: (contents) => {
				received.push(contents);
				return JSON.stringify(contents, null, "\t");
			},
		});

		const expected = {
			version: packageVersion,
			metrics: ["characters", "lines"],
			count: 2,
			baseline: { "a.ts": [12, 3], "b.ts": [11, null] },
		};
		expect(received).toEqual([expected]);
		expect(baselineText(repository)).toBe(JSON.stringify(expected, null, "\t"));
	});

	test("check --write uses the configured format", (t) => {
		const repository = temporaryRepository(t);
		repository.write("b.ts", sized(11, 1));
		repository.write("a.ts", sized(12, 3));
		baseline({ root: repository.root, ...limits, baselineFormat: "pretty" });
		repository.write("a.ts", sized(11, 3));

		const result = check({
			root: repository.root,
			...limits,
			baselineFormat: "compact",
			write: true,
		});

		expect(result.written).toBe(true);
		expect(baselineText(repository)).toBe(
			`{"version":"${packageVersion}","metrics":["characters","lines"],"count":2,"baseline":{"a.ts":[11,3],"b.ts":[11,null]}}\n`,
		);
	});

	test.for<[string, (contents: Baseline) => string]>([
		[
			"drops an entry",
			(contents) => JSON.stringify({ ...contents, baseline: {} }),
		],
		[
			"matches a baseline it changed",
			(contents) => {
				Reflect.deleteProperty(contents.baseline, "a.ts");
				return JSON.stringify(contents);
			},
		],
		["isn't JSON", () => "not json"],
		["isn't a string", () => 42 as unknown as string],
		[
			"throws",
			() => {
				throw new Error("formatter broke");
			},
		],
	])(
		"a formatter whose output %s fails and leaves the baseline unchanged",
		([, format], t) => {
			const repository = temporaryRepository(t);
			repository.write("b.ts", sized(11, 1));
			repository.write("a.ts", sized(12, 3));
			baseline({ root: repository.root, ...limits, baselineFormat: "pretty" });
			const before = baselineText(repository);
			repository.write("a.ts", sized(11, 3));

			const write = () =>
				check({
					root: repository.root,
					files: ["*.ts"],
					maxCharacters: 10,
					maxLines: 2,
					baselineFormat: format,
					write: true,
				});

			expect(write).toThrow(LimitFileSizeError);
			expect(write).toThrow(/baselineFormat/);
			expect(baselineText(repository)).toBe(before);
		},
	);

	test("an unknown format name is a configuration error", (t) => {
		const repository = temporaryRepository(t);

		expect(() =>
			check({
				root: repository.root,
				maxLines: 1,
				baselineFormat: "tabs" as BaselineFormat,
			}),
		).toThrow(/baselineFormat must be pretty, compact or a function/);
	});
});
