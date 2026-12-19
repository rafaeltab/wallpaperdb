import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
	type BaselineOptions,
	baseline,
	type CheckOptions,
	check,
	LimitFileSizeError,
} from "../src/index.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

describe("check failures", packageInterfaceTests, () => {
	test.for<[string, Record<string, unknown>, string]>([
		["no limit", {}, "Set maxCharacters, maxLines or both"],
		[
			"a negative limit",
			{ maxLines: -1 },
			"maxLines must be a non-negative integer",
		],
		[
			"a fractional limit",
			{ maxCharacters: 1.5 },
			"maxCharacters must be a non-negative integer",
		],
		[
			"a limit given as text",
			{ maxCharacters: "10" },
			"maxCharacters must be a non-negative integer",
		],
		[
			"patterns that aren't a list",
			{ maxLines: 1, files: "**" },
			"files must be",
		],
		["a pattern that isn't text", { maxLines: 1, files: [1] }, "files must be"],
		["a root that isn't text", { maxLines: 1, root: 1 }, "root must be"],
		[
			"an empty baseline file name",
			{ maxLines: 1, baselineFile: "" },
			"baselineFile must be",
		],
		["write that isn't a flag", { maxLines: 1, write: "yes" }, "write must be"],
		[
			"an includeIgnored that isn't a boolean",
			{ maxLines: 1, includeIgnored: "yes" },
			"includeIgnored must be true or false",
		],
		[
			"an ignoreInvalidPaths that isn't a boolean",
			{ maxLines: 1, ignoreInvalidPaths: 1 },
			"ignoreInvalidPaths must be true or false",
		],
	])("%s is a configuration error", ([, options, message], t) => {
		const repository = temporaryRepository(t);

		expect(() =>
			check({ root: repository.root, ...options } as CheckOptions),
		).toThrow(LimitFileSizeError);
		expect(() =>
			check({ root: repository.root, ...options } as CheckOptions),
		).toThrow(message);
	});

	test("an unreadable baseline is an error", (t) => {
		const repository = temporaryRepository(t);
		repository.write("baseline/file.txt", "");

		expect(() =>
			check({ root: repository.root, maxLines: 1, baselineFile: "baseline" }),
		).toThrow(/Cannot read the baseline .*baseline: EISDIR/);
	});

	test("baseline rejects invalid options too", (t) => {
		const repository = temporaryRepository(t);

		expect(() =>
			baseline({
				root: repository.root,
				maxLines: 1,
				force: 1,
			} as unknown as BaselineOptions),
		).toThrow(/force must be true or false/);
	});

	test("a root outside a Git repository is a Git error", (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "limit-file-size-"));
		t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));

		expect(() => check({ root, maxLines: 1 })).toThrow(LimitFileSizeError);
		expect(() => check({ root, maxLines: 1 })).toThrow(/git ls-files failed/);
	});
});
