import { describe, expect, test } from "vitest";
import { packageVersion } from "./helpers/baseline.ts";
import { run } from "./helpers/command.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { commandTests } from "./helpers/tags.ts";

/** A line for every command and option the spec asks --help to document. */
const documented = [
	/^ {2}check\s/m,
	/^ {2}baseline create\s/m,
	/^ {4}--force\s/m,
	/^ {2}--max-characters <n>\s/m,
	/^ {2}--max-lines <n>\s/m,
	/^ {2}--all\s/m,
	/^ {2}--staged\s/m,
	/^ {2}--since \[ref\]\s.*\n.*origin\/\$GITHUB_BASE_REF/m,
	/^ {2}--write\s/m,
	/^ {2}--baseline-file <path>\s.*\.limit-file-size\/baseline\.json/m,
	/^ {2}--baseline-format <name>\s+pretty \(the default\) or compact/m,
	/^ {2}--include-ignored\s/m,
	/^ {2}--ignore-invalid-paths\s/m,
	/^ {2}--root <dir>\s/m,
	/^ {2}-c, --config <file>\s/m,
	/^ {2}--no-config\s/m,
	/limit-file-size\.config\.\{ts,mts,cts,js,mjs,cjs,json,jsonc\}/,
	/^ {2}--reporter <name>\s+pretty[\s\S]*text[\s\S]*json and json-pretty/m,
	/^ {2}-q, --quiet\s/m,
	/^ {2}-h, --help\s/m,
	/^ {2}-v, --version\s/m,
	/NO_COLOR/,
	/FORCE_COLOR/,
	/! patterns in single quotes/,
	/^Exit codes:\n {2}0 .*\n {2}1 .*\n {2}2 /m,
	/^Examples:\n {2}One-off.*\n {2}Adoption.*\n {2}Pre-commit.*\n {2}CI:/m,
];

describe("limit-file-size --help and --version", commandTests, () => {
	test.for([
		["--help"],
		["-h"],
		["check", "--help"],
		["baseline", "create", "-h"],
		["--bogus", "--help"],
	])("%s prints the usage and exits 0", (args, t) => {
		const repository = temporaryRepository(t);

		const result = run(repository.root, ...args);

		expect(result).toMatchObject({ status: 0, stderr: "" });
		expect(result.stdout).toMatch(/^Usage: limit-file-size/);
		for (const topic of documented) {
			expect(result.stdout).toMatch(topic);
		}
	});

	test.for([["--version"], ["-v"], ["check", "-v"]])(
		"%s prints the package version",
		(args, t) => {
			const repository = temporaryRepository(t);

			expect(run(repository.root, ...args)).toMatchObject({
				status: 0,
				stdout: `${packageVersion}\n`,
				stderr: "",
			});
		},
	);

	test("--help after -- is a pattern", (t) => {
		const repository = temporaryRepository(t);
		repository.write("--help", "a\nb\n");

		const result = run(
			repository.root,
			"--max-lines=1",
			"--reporter=json",
			"--",
			"--help",
		);

		expect(JSON.parse(result.stdout)).toMatchObject({
			violations: [{ path: "--help" }],
		});
	});
});
