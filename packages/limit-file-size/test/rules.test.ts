import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
	baseline,
	check,
	LimitFileSizeError,
	type Scope,
} from "../src/index.ts";
import {
	defaultBaselineFile,
	packageVersion,
	sized,
} from "./helpers/baseline.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";

describe("rules", packageInterfaceTests, () => {
	test("a rule that only sets maxLines keeps the top-level maxCharacters", (t) => {
		const repository = temporaryRepository(t);
		repository.write("notes.md", sized(11, 5));

		const result = check({
			root: repository.root,
			maxCharacters: 10,
			maxLines: 2,
			rules: [{ files: ["**/*.md"], maxLines: 5 }],
		});

		expect(result.violations).toEqual([
			{
				path: "notes.md",
				metric: "characters",
				size: 11,
				limit: 10,
				reason: "limit",
			},
		]);
	});

	test("the later of two matching rules sets the limits", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.test.ts", sized(4, 4));
		repository.write("a.ts", sized(4, 4));

		const result = check({
			root: repository.root,
			maxLines: 1,
			rules: [
				{ files: ["**/*.test.ts"], maxLines: 5 },
				{ files: ["**/*.ts"], maxLines: 3 },
			],
		});

		expect(result.violations).toEqual([
			{
				path: "a.test.ts",
				metric: "lines",
				size: 4,
				limit: 3,
				reason: "limit",
			},
			{ path: "a.ts", metric: "lines", size: 4, limit: 3, reason: "limit" },
		]);
	});

	test("a rule's last matching pattern decides whether it applies", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", sized(4, 4));
		repository.write("b.ts", sized(4, 4));

		const result = check({
			root: repository.root,
			maxLines: 10,
			rules: [{ files: ["*.ts", "!b.ts"], maxLines: 3 }],
		});

		expect(result.violations).toEqual([
			{ path: "a.ts", metric: "lines", size: 4, limit: 3, reason: "limit" },
		]);
	});

	test.for<[string, Scope]>([
		["staged", "staged"],
		["since", { since: "HEAD" }],
	])("rules set the limits in the %s scope", ([, scope], t) => {
		const repository = temporaryRepository(t);
		repository.write("committed.ts", sized(4, 4));
		repository.git("add", "--all");
		repository.git("commit", "--quiet", "-m", "initial");
		repository.write("a.md", sized(4, 4));
		repository.write("a.ts", sized(4, 4));
		repository.git("add", "a.md", "a.ts");

		const result = check({
			root: repository.root,
			maxLines: 1,
			rules: [{ files: ["*.md"], maxLines: 5 }],
			scope,
		});

		expect(result).toMatchObject({
			checked: 2,
			violations: [{ path: "a.ts", metric: "lines", size: 4, limit: 1 }],
		});
	});

	test("rules only set limits for files the top-level patterns select", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.ts", sized(4, 4));
		repository.write("a.md", sized(4, 4));

		const result = check({
			root: repository.root,
			files: ["*.ts"],
			rules: [{ files: ["**"], maxLines: 3 }],
		});

		expect(result).toMatchObject({
			checked: 1,
			violations: [{ path: "a.ts", metric: "lines", limit: 3 }],
		});
	});

	test("the baseline has a column for each metric a rule limits", (t) => {
		const repository = temporaryRepository(t);
		repository.write("a.md", sized(20, 4));
		repository.write("a.ts", sized(4, 4));

		baseline({
			root: repository.root,
			files: ["*.md", "*.ts"],
			maxCharacters: 10,
			rules: [{ files: ["*.ts"], maxLines: 3 }],
		});

		expect(
			JSON.parse(
				fs.readFileSync(
					path.join(repository.root, defaultBaselineFile),
					"utf8",
				),
			),
		).toEqual({
			version: packageVersion,
			metrics: ["characters", "lines"],
			count: 2,
			baseline: { "a.md": [20, null], "a.ts": [null, 4] },
		});
	});

	test.for<[string, Record<string, unknown>, RegExp]>([
		[
			"no limit anywhere",
			{ rules: [{ files: ["**"] }] },
			/Set maxCharacters, maxLines or both/,
		],
		[
			"rules that aren't a list",
			{ maxLines: 1, rules: {} },
			/rules must be an array/,
		],
		[
			"a rule that isn't an object",
			{ maxLines: 1, rules: ["**"] },
			/rules\[0\] must be an object/,
		],
		[
			"a rule without files",
			{ maxLines: 1, rules: [{ maxLines: 2 }] },
			/rules\[0\] needs files/,
		],
		[
			"a rule with an invalid limit",
			{ rules: [{ files: ["**"], maxLines: -1 }] },
			/rules\[0\]\.maxLines must be a non-negative integer/,
		],
		[
			"a rule with an unsupported pattern",
			{ maxLines: 1, rules: [{ files: ["+(a).ts"] }] },
			/Unsupported file pattern/,
		],
	])("%s is a configuration error", ([, options, message], t) => {
		const repository = temporaryRepository(t);

		const run = () => check({ root: repository.root, ...options });

		expect(run).toThrow(LimitFileSizeError);
		expect(run).toThrow(message);
	});
});
