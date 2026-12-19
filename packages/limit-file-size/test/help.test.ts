import { describe, expect, test } from "vitest";
import { packageVersion } from "./helpers/baseline.ts";
import { run } from "./helpers/command.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { commandTests } from "./helpers/tags.ts";

/** Every command, option and topic the spec asks --help to document. */
const documented = [
	"check",
	"baseline create",
	"--force",
	"--max-characters",
	"--max-lines",
	"--all",
	"--staged",
	"--since",
	"GITHUB_BASE_REF",
	"--write",
	"--baseline-file",
	"--baseline-format",
	"pretty",
	"compact",
	"--include-ignored",
	"--ignore-invalid-paths",
	"-c, --config",
	"--no-config",
	"--root",
	"--reporter",
	"text",
	"json-pretty",
	"-q, --quiet",
	"-h, --help",
	"-v, --version",
	"NO_COLOR",
	"FORCE_COLOR",
	"limit-file-size.config.{ts,mts,cts,js,mjs,cjs,json,jsonc}",
	".limit-file-size/baseline.json",
	"single quotes",
	"Exit codes",
	"Examples",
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
			expect(result.stdout).toContain(topic);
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
