import { describe, expect, test } from "vitest";
import { sized } from "./helpers/baseline.ts";
import { run, runWith } from "./helpers/command.ts";
import { temporaryRepository } from "./helpers/repository.ts";
import { commandTests } from "./helpers/tags.ts";

/**
 * `main` holds `old.ts`; the checked-out `feature` branch commits `new.ts`,
 * and `staged.ts` is staged. Each file has 11 characters.
 */
function scoped(t: Parameters<typeof temporaryRepository>[0]) {
	const repository = temporaryRepository(t);
	repository.write("old.ts", sized(11, 1));
	repository.git("add", "old.ts");
	repository.git("commit", "--quiet", "-m", "main");
	repository.git("update-ref", "refs/remotes/origin/main", "HEAD");
	repository.git("switch", "--quiet", "--create", "feature");
	repository.write("new.ts", sized(11, 1));
	repository.git("add", "new.ts");
	repository.git("commit", "--quiet", "-m", "feature");
	repository.write("staged.ts", sized(11, 1));
	repository.git("add", "staged.ts");
	return repository;
}

function violatingPaths(stdout: string): string[] {
	return JSON.parse(stdout).violations.map(
		(violation: { path: string }) => violation.path,
	);
}

const json = ["--max-characters=10", "--reporter=json"];

describe("limit-file-size scope flags", commandTests, () => {
	test("--staged checks the staged files", (t) => {
		const repository = scoped(t);

		const result = run(repository.root, "--staged", ...json);

		expect(result.status).toBe(1);
		expect(JSON.parse(result.stdout)).toEqual({
			ok: false,
			checked: 1,
			violations: [
				{
					path: "staged.ts",
					metric: "characters",
					size: 11,
					limit: 10,
					reason: "limit",
				},
			],
			tightenable: [],
			written: false,
			warnings: [],
		});
	});

	test.for([
		["--since main", ["--since", "main"]],
		["--since=main", ["--since=main"]],
	])("%s checks the files changed since main", ([, flags], t) => {
		const repository = scoped(t);

		const result = run(repository.root, ...flags, ...json, "**/*.ts");

		expect(result.status).toBe(1);
		expect(violatingPaths(result.stdout)).toEqual(["new.ts", "staged.ts"]);
	});

	test("--since without a ref compares with origin/$GITHUB_BASE_REF", (t) => {
		const repository = scoped(t);

		const result = runWith(
			{ GITHUB_BASE_REF: "main" },
			repository.root,
			"--since",
			...json,
		);

		expect(result.status).toBe(1);
		expect(violatingPaths(result.stdout)).toEqual(["new.ts", "staged.ts"]);
	});

	test("--all checks every file", (t) => {
		const repository = scoped(t);

		const result = run(repository.root, "--all", ...json);

		expect(violatingPaths(result.stdout)).toEqual([
			"new.ts",
			"old.ts",
			"staged.ts",
		]);
	});

	test.for([
		["--since without a ref or GITHUB_BASE_REF", ["--since"]],
		["a ref that can't be resolved", ["--since", "missing"]],
		["two scopes", ["--staged", "--since", "main"]],
		["a scope for baseline create", ["baseline", "create", "--staged"]],
	])("exits 2 for %s", ([, flags], t) => {
		const repository = scoped(t);

		const result = run(repository.root, ...flags, "--max-characters=10");

		expect(result.status).toBe(2);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(/^limit-file-size: /);
	});
});
