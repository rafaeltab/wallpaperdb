import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	createTestingGlossaryTags,
	selectsQuarantinedTests,
	testingGlossaryTags,
	testTagViolations,
} from "../src/test-tags.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const glossary = readFileSync(
	new URL("../../../TESTING_GLOSSARY.md", import.meta.url),
	"utf8",
);

// Fixture runs are not repository test executions; keep them out of CI capture.
const { CI_PERFORMANCE_TEST_CAPTURE_DIR: _capture, ...inherited } = process.env;
const fixtureEnvironment = { ...inherited, CI: "true" };

/** Runs the policy fixture workspace the way a package script would. */
function runFixtures(...args: string[]) {
	return spawnSync(
		process.execPath,
		[
			fileURLToPath(
				new URL("vitest.mjs", import.meta.resolve("vitest/package.json")),
			),
			"run",
			"--config",
			"test/fixtures/policy/vitest.config.mjs",
			...args,
		],
		{ cwd: root, encoding: "utf8", env: fixtureEnvironment },
	);
}

const detail = {
	tags: [
		"scope/detail",
		"boundary/unit",
		"type/functional",
		"technique/example-based",
	],
};

describe("glossary test tag policy", detail, () => {
	it("defines exactly the tags named by the glossary", () => {
		const documented = [...glossary.matchAll(/^Tag: `([^`]+)`$/gm)].map(
			([, name]) => name,
		);
		expect(testingGlossaryTags.map((tag) => tag.name).sort()).toEqual(
			documented.sort(),
		);
	});

	it("fails a run containing an unclassified test that the tag filter excludes", () => {
		const run = runFixtures("--tags-filter=boundary/unit");
		expect(run.status).toBe(1);
		expect(run.stderr).toContain(
			"test/fixtures/policy/unclassified.spec.mjs > integration > lacks a boundary: missing a boundary/* tag",
		);
		expect(run.stderr).not.toContain("classified.spec.mjs > classified");
	});

	it("passes a run whose tests all carry a valid classification", () => {
		const run = runFixtures("policy/classified");
		expect(run.stderr).not.toContain("TESTING_GLOSSARY.md");
		expect(run.status).toBe(0);
	});

	it.each([
		[["scope/capability", "boundary/unit"]],
		[["scope/driven-adapter", "boundary/integration", "type/contract"]],
		[["scope/detail", "boundary/unit", "type/contract", "type/functional"]],
		[["scope/journey", "boundary/e2e", "status/flaky", "purpose/regression"]],
		[["scope/package-interface", "boundary/unit", "type/functional"]],
		[["scope/package-interface", "boundary/integration", "type/functional"]],
		[["scope/command", "boundary/integration", "type/functional"]],
	])("accepts a permitted classification %j", (tags) => {
		expect(testTagViolations(tags)).toEqual([]);
	});

	it.each([
		[["boundary/unit"], ["missing a scope/* tag"]],
		[["scope/capability"], ["missing a boundary/* tag"]],
		[
			["scope/capability", "scope/detail", "boundary/unit"],
			["has more than one scope/* tag"],
		],
		[
			["scope/detail", "boundary/unit", "boundary/integration"],
			["has more than one boundary/* tag"],
		],
		[
			["scope/capability", "boundary/integration"],
			["scope/capability does not permit boundary/integration"],
		],
		[
			["scope/service-composition", "boundary/unit"],
			["scope/service-composition does not permit boundary/unit"],
		],
		[
			["scope/driving-adapter", "boundary/unit", "type/functional"],
			["scope/driving-adapter does not permit type/functional"],
		],
		[
			["scope/command", "boundary/unit", "type/functional"],
			["scope/command does not permit boundary/unit"],
		],
		[
			["scope/command", "boundary/e2e", "type/functional"],
			["scope/command does not permit boundary/e2e"],
		],
		[
			["scope/command", "boundary/integration", "type/contract"],
			["scope/command does not permit type/contract"],
		],
		[
			["scope/package-interface", "boundary/e2e", "type/functional"],
			["scope/package-interface does not permit boundary/e2e"],
		],
		[
			["scope/package-interface", "boundary/unit", "type/contract"],
			["scope/package-interface does not permit type/contract"],
		],
		[["scope/typo", "boundary/unit"], ["scope/typo is not a glossary scope"]],
		[
			["scope/constructor", "boundary/unit"],
			["scope/constructor is not a glossary scope"],
		],
	])("rejects %j", (tags, violations) => {
		expect(testTagViolations(tags)).toEqual(violations);
	});

	it("counts a tag inherited and redeclared as one classification", () => {
		expect(
			testTagViolations(["scope/detail", "boundary/unit", "scope/detail"]),
		).toEqual([]);
	});

	it.each([
		[["vitest", "run"], false],
		[["vitest", "run", "--tags-filter=boundary/unit"], false],
		[["vitest", "run", "--tags-filter=!status/quarantined"], false],
		[
			["vitest", "run", "--tags-filter=boundary/unit && !status/quarantined"],
			false,
		],
		[["vitest", "run", "--tags-filter=not status/quarantined"], false],
		[
			[
				"vitest",
				"run",
				"--tags-filter=not status/quarantined || scope/journey",
			],
			false,
		],
		[["vitest", "run", "--tags-filter=!(status/quarantined)"], false],
		[["vitest", "run", "--tags-filter=status/quarantined"], true],
		[["vitest", "run", "--tags-filter", "status/quarantined"], true],
		[
			["vitest", "run", "--tags-filter=boundary/e2e && status/quarantined"],
			true,
		],
	])("detects quarantined tag selection for %j -> %s", (argv, expected) => {
		expect(selectsQuarantinedTests(argv)).toBe(expected);
		const quarantined = createTestingGlossaryTags(argv).find(
			(tag) => tag.name === "status/quarantined",
		);
		expect(quarantined?.skip).toBe(!expected);
	});

	it("skips status/quarantined tests in default boundary runs and executes them when explicitly selected", () => {
		const skippedRun = runFixtures(
			"policy/quarantined",
			"--tags-filter=boundary/e2e",
		);
		expect(skippedRun.status, skippedRun.stdout + skippedRun.stderr).toBe(0);
		expect(skippedRun.stdout).toContain("1 skipped");

		const quarantineSuiteRun = runFixtures(
			"policy/quarantined",
			"--tags-filter=status/quarantined",
		);
		expect(
			quarantineSuiteRun.status,
			quarantineSuiteRun.stdout + quarantineSuiteRun.stderr,
		).toBe(0);
		expect(quarantineSuiteRun.stdout).toContain("1 passed");
	});
});
