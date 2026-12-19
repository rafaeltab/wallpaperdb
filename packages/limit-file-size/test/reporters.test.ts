import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, test } from "vitest";
import {
	defaultBaselineFile,
	packageVersion,
	prettyBaseline,
	sized,
} from "./helpers/baseline.ts";
import { run, runWith } from "./helpers/command.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { commandTests } from "./helpers/tags.ts";

const limits = ["--max-characters=10", "--max-lines=2", "**/*.ts"];

/**
 * Three violations in two files, one tightenable baseline value and a
 * baseline count warning, under the limits above.
 */
function repositoryWithEverything(
	t: Parameters<typeof temporaryRepository>[0],
) {
	const repository = temporaryRepository(t);
	repository.write("grown.ts", sized(14, 1));
	repository.write("new.ts", sized(11, 3));
	repository.write("shrunk.ts", sized(12, 1));
	repository.write("small.ts", sized(2, 1));
	repository.write(
		defaultBaselineFile,
		prettyBaseline(
			packageVersion,
			["characters", "lines"],
			[
				["grown.ts", [12, null]],
				["shrunk.ts", [15, null]],
			],
		).replace('"count": 2', '"count": 3'),
	);
	return repository;
}

const warning = (root: string) =>
	`Warning: The baseline ${path.join(root, defaultBaselineFile)} count is 3 but it has 2 entries; the next write fixes it.`;
const hint =
	"1 baseline value can be tightened; run again with --write: limit-file-size --write --max-characters=10 --max-lines=2 '**/*.ts'";
const violations = [
	"grown.ts",
	"  14 characters, over its baseline of 12",
	"new.ts",
	"  11 characters, over the limit of 10",
	"  3 lines, over the limit of 2",
];
const textViolations = [
	"grown.ts: 14 characters, over its baseline of 12",
	"new.ts: 11 characters, over the limit of 10",
	"new.ts: 3 lines, over the limit of 2",
	"",
].join("\n");
const pretty = (root: string) =>
	[
		...violations,
		"",
		warning(root),
		hint,
		"Checked 4 files: 3 violations in 2 files.",
		"",
	].join("\n");

describe("limit-file-size reporters", commandTests, () => {
	test("pretty groups violations by file, then warnings, hints and a summary", (t) => {
		const repository = repositoryWithEverything(t);

		const result = runWith({ NO_COLOR: "1" }, repository.root, ...limits);

		expect(result).toMatchObject({
			status: 1,
			stdout: pretty(repository.root),
			stderr: "",
		});
	});

	test.for<[string, Record<string, string>]>([
		["FORCE_COLOR is 1", { FORCE_COLOR: "1" }],
		["FORCE_COLOR is empty", { FORCE_COLOR: "" }],
		["FORCE_COLOR overrides NO_COLOR", { FORCE_COLOR: "1", NO_COLOR: "1" }],
	])("pretty colours its output when %s", ([, env], t) => {
		const repository = repositoryWithEverything(t);

		const result = runWith(env, repository.root, ...limits);

		expect(result.stdout).toContain("\u001b[");
		expect(stripVTControlCharacters(result.stdout)).toBe(
			pretty(repository.root),
		);
	});

	test.for<[string, Record<string, string>]>([
		["output isn't a terminal", {}],
		["FORCE_COLOR is 0", { FORCE_COLOR: "0" }],
		["FORCE_COLOR is false", { FORCE_COLOR: "false" }],
	])("pretty has no colour when %s", ([, env], t) => {
		const repository = repositoryWithEverything(t);

		const result = runWith(env, repository.root, ...limits);

		expect(result.stdout).toBe(pretty(repository.root));
	});

	test("text prints one line per violation, and the rest to stderr", (t) => {
		const repository = repositoryWithEverything(t);

		const result = runWith(
			{ FORCE_COLOR: "1" },
			repository.root,
			"--reporter=text",
			...limits,
		);

		expect(result).toMatchObject({
			status: 1,
			stdout: textViolations,
			stderr: [
				warning(repository.root),
				"1 baseline value can be tightened; run again with --write: limit-file-size --write --reporter=text --max-characters=10 --max-lines=2 '**/*.ts'",
				"",
			].join("\n"),
		});
	});

	test.for<[string[], string]>([
		[["--quiet"], `${violations.join("\n")}\n`],
		[["-q"], `${violations.join("\n")}\n`],
		[["-q", "--reporter", "text"], textViolations],
	])("%s shows only the violations", ([flags, stdout], t) => {
		const repository = repositoryWithEverything(t);

		const result = run(repository.root, ...flags, ...limits);

		expect(result).toMatchObject({ status: 1, stdout, stderr: "" });
	});

	test("--quiet prints nothing without violations", (t) => {
		const repository = temporaryRepository(t);
		repository.write("small.ts", sized(2, 1));

		expect(run(repository.root, "-q", ...limits)).toMatchObject({
			status: 0,
			stdout: "",
			stderr: "",
		});
		expect(
			run(repository.root, "baseline", "create", "--quiet", ...limits),
		).toMatchObject({ status: 0, stdout: "", stderr: "" });
	});

	test("the hint keeps the command and quotes patterns for the shell", (t) => {
		const repository = repositoryWithEverything(t);

		const result = run(
			repository.root,
			"check",
			"--max-characters",
			"10",
			"--max-lines=2",
			"**/*.ts",
			"!it's.ts",
		);

		expect(result.stdout).toContain(
			`run again with --write: limit-file-size check --write --max-characters 10 --max-lines=2 '**/*.ts' '!it'\\''s.ts'\n`,
		);
	});

	test("text describes baseline create like pretty, without colour", (t) => {
		const repository = repositoryWithEverything(t);

		const result = runWith(
			{ FORCE_COLOR: "1" },
			repository.root,
			"baseline",
			"create",
			"--force",
			"--reporter",
			"text",
			...limits,
		);

		expect(result.stdout).toBe(
			`Wrote ${defaultBaselineFile} with 4 changed values.\n`,
		);
	});

	test("text prints baseline create warnings to stderr", (t) => {
		const repository = temporaryRepository(t);
		repository.write("small.ts", sized(2, 1));

		const result = run(
			repository.root,
			"baseline",
			"create",
			"--reporter=text",
			"--max-lines=2",
			"*.tss",
		);

		expect(result).toMatchObject({
			status: 0,
			stdout: `Wrote ${defaultBaselineFile} with 0 changed values.\n`,
			stderr: 'Warning: No files match the patterns ["*.tss"]\n',
		});
	});
});
