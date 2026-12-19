import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { defaultBaselineFile } from "./helpers/baseline.ts";
import { run } from "./helpers/command.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { commandTests } from "./helpers/tags.ts";

/**
 * A repository with a TypeScript config limiting lines to 2, except 4 for
 * Markdown, and files of 3 lines: two TypeScript files and one Markdown file.
 */
function configuredRepository(t: Parameters<typeof temporaryRepository>[0]) {
	const repository = temporaryRepository(t);
	repository.write(
		"limit-file-size.config.ts",
		[
			"const files: string[] = ['src/**'];",
			"export default {",
			"  maxLines: 2,",
			"  files,",
			"  rules: [{ files: ['**/*.md'], maxLines: 4 }],",
			"};",
			"",
		].join("\n"),
	);
	repository.write("src/a.ts", "1\n2\n3\n");
	repository.write("src/nested/b.ts", "1\n2\n3\n");
	repository.write("src/c.md", "1\n2\n3\n");
	repository.write("d.ts", "1\n2\n3\n");
	return repository;
}

function report(result: { stdout: string }) {
	const parsed: {
		checked: number;
		violations: { path: string; limit: number }[];
	} = JSON.parse(result.stdout);
	return {
		checked: parsed.checked,
		violations: parsed.violations.map(({ path, limit }) => [path, limit]),
	};
}

describe("limit-file-size with a config file", commandTests, () => {
	test("finds the config from a subdirectory and checks paths relative to it", (t) => {
		const repository = configuredRepository(t);

		const result = run(
			path.join(repository.root, "src/nested"),
			"--reporter=json",
		);

		expect(result.status).toBe(1);
		expect(report(result)).toEqual({
			checked: 3,
			violations: [
				["src/a.ts", 2],
				["src/nested/b.ts", 2],
			],
		});
	});

	test("flags override config values", (t) => {
		const repository = configuredRepository(t);

		const result = run(repository.root, "--max-lines", "3", "--reporter=json");

		expect(result.status).toBe(0);
		expect(report(result)).toEqual({ checked: 3, violations: [] });
	});

	test("positional patterns replace the top-level files and keep the rules", (t) => {
		const repository = configuredRepository(t);

		const result = run(repository.root, "--reporter=json", "d.ts", "**/*.md");

		expect(report(result)).toEqual({
			checked: 2,
			violations: [["d.ts", 2]],
		});
	});

	test("--config and -c choose the config file", (t) => {
		const repository = configuredRepository(t);
		repository.write(
			"configs/loose.json",
			'{ "maxLines": 3, "root": "..", "files": ["src/**", "d.ts"] }',
		);

		const long = run(
			repository.root,
			"--config",
			"configs/loose.json",
			"--reporter=json",
		);
		const short = run(
			repository.root,
			"-c",
			"configs/loose.json",
			"--reporter=json",
		);

		expect(report(long)).toEqual({ checked: 4, violations: [] });
		expect(short.stdout).toBe(long.stdout);
	});

	test("--no-config ignores the config file", (t) => {
		const repository = configuredRepository(t);

		const result = run(
			repository.root,
			"--no-config",
			"--max-lines=1",
			"--reporter=json",
			"src/c.md",
		);

		expect(report(result)).toEqual({
			checked: 1,
			violations: [["src/c.md", 1]],
		});
	});

	test("exits 2 when neither the config nor the flags set a limit", (t) => {
		const repository = temporaryRepository(t);
		repository.write(
			"limit-file-size.config.json",
			'{ "rules": [{ "files": ["**"] }] }',
		);

		const result = run(repository.root);

		expect(result).toMatchObject({ status: 2, stdout: "" });
		expect(result.stderr).toMatch(/Set maxCharacters, maxLines or both/);
	});

	test("--baseline-format compact writes the baseline on one line", (t) => {
		const repository = configuredRepository(t);

		const result = run(
			repository.root,
			"baseline",
			"create",
			"--baseline-format=compact",
		);

		expect(result.status).toBe(0);
		const text = fs.readFileSync(
			path.join(repository.root, defaultBaselineFile),
			"utf8",
		);
		expect(text.split("\n")).toEqual([
			expect.stringContaining('"src/a.ts":[3]'),
			"",
		]);
	});

	test.for<[string, string[], RegExp]>([
		[
			"both --config and --no-config",
			["--config", "x.json", "--no-config"],
			/either --config or --no-config/,
		],
		["a missing --config", ["-c", "missing.json"], /doesn't exist/],
		[
			"an unknown baseline format",
			["--baseline-format", "tabs"],
			/--baseline-format must be pretty or compact/,
		],
	])("exits 2 for %s", ([, args, message], t) => {
		const repository = configuredRepository(t);

		const result = run(repository.root, ...args);

		expect(result).toMatchObject({ status: 2, stdout: "" });
		expect(result.stderr).toMatch(message);
	});
});
