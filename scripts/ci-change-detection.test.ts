import { readFileSync } from "node:fs";
import picomatch from "picomatch";
import { describe, expect, test } from "vitest";
import { functionalDetailTests } from "./test-tags.ts";

function workflow(name: string) {
	const source = readFileSync(
		new URL(`../.github/workflows/${name}.yml`, import.meta.url),
		"utf8",
	);
	const jobs = new Map<string, string>();
	for (const section of source
		.slice(source.indexOf("\njobs:\n"))
		.split(/^ {2}(?=[\w-]+:\n)/m)) {
		const match = section.match(/^([\w-]+):\n/);
		if (match) jobs.set(match[1], section);
	}
	return { triggers: source.slice(0, source.indexOf("\njobs:\n")), jobs };
}

function changes(name: string) {
	const job = workflow(name).jobs.get("changes");
	if (!job) throw new Error(`${name} has no changes job`);
	return job;
}

// Evaluates a filter the way dorny/paths-filter does: each pattern is a
// picomatch matcher with dot files enabled, combined by predicate-quantifier.
function filterMatches(name: string, filter: string, files: string[]) {
	const job = changes(name);
	const block = job.match(
		new RegExp(`^ {12}${filter}:\\n((?: {14}- '[^']+'\\n)+)`, "m"),
	);
	if (!block) throw new Error(`${name} has no ${filter} filter`);
	const matchers = [...block[1].matchAll(/'([^']+)'/g)].map(([, pattern]) =>
		picomatch(pattern, { dot: true }),
	);
	const every = /predicate-quantifier: every/.test(job);
	return files.some((file) =>
		every
			? matchers.every((matches) => matches(file))
			: matchers.some((matches) => matches(file)),
	);
}

const workflows = [
	["ci", "code"],
	["e2e", "code"],
	["readme-links", "markdown"],
] as const;

describe("CI change detection", functionalDetailTests, () => {
	// A workflow skipped by a path filter leaves its required checks pending.
	test.each(workflows)(
		"%s runs on every pull request and push to main",
		(name) => {
			const { triggers } = workflow(name);
			expect(triggers).toMatch(/^ {2}push:\n {4}branches: \[main\]\n/m);
			expect(triggers).toMatch(/^ {2}pull_request:\n/m);
			expect(triggers).not.toMatch(/^\s+paths(?:-ignore)?:/m);
		},
	);

	test.each(workflows)(
		"%s skips each job unless change detection reports %s changes",
		(name, filter) => {
			const gated = [...workflow(name).jobs].filter(
				([job]) => job !== "changes",
			);
			expect(gated.length > 0).toBeTruthy();
			for (const [, job] of gated) {
				expect(job).toMatch(/^ {4}needs: changes$/m);
				expect(job).toMatch(
					new RegExp(
						`^ {4}if: needs\\.changes\\.outputs\\.${filter} == 'true'$`,
						"m",
					),
				);
			}
		},
	);

	test.each(workflows)(
		"%s reports the %s filter result for pull requests and pushes",
		(name, filter) => {
			const job = changes(name);
			expect(job).toMatch(/^ {6}pull-requests: read$/m);
			expect(job).toMatch(
				/- name: Checkout code\n {8}if: github\.event_name == 'push'\n/,
			);
			expect(job).toMatch(/uses: dorny\/paths-filter@/);
			expect(job).toMatch(
				new RegExp(
					`^ {6}${filter}: \\$\\{\\{ .*steps\\.filter\\.outputs\\.${filter} == 'true' \\}\\}$`,
					"m",
				),
			);
		},
	);

	test.each([
		[["apps/user/src/index.ts"], true],
		[[".github/workflows/ci.yml"], true],
		[["Makefile"], true],
		[["README.md", "apps/user/src/index.ts"], true],
		[["README.md"], false],
		[["apps/user/README.md", ".github/pull_request_template.md"], false],
	])("the code filter reports %j as %s", (files, expected) => {
		for (const name of ["ci", "e2e"]) {
			expect(filterMatches(name, "code", files)).toBe(expected);
		}
	});

	test.each([
		[["README.md"], true],
		[[".github/pull_request_template.md"], true],
		[["apps/user/src/index.ts", "apps/user/README.md"], true],
		[["apps/user/src/index.ts"], false],
	])("the markdown filter reports %j as %s", (files, expected) => {
		expect(filterMatches("readme-links", "markdown", files)).toBe(expected);
	});

	test.each(["ci", "e2e"])(
		"a manual %s run checks everything without detecting changes",
		(name) => {
			const job = changes(name);
			expect(job).toMatch(
				/^ {6}code: \$\{\{ github\.event_name == 'workflow_dispatch' \|\| /m,
			);
			expect(job).toMatch(
				/id: filter\n {8}if: github\.event_name != 'workflow_dispatch'\n/,
			);
		},
	);
});
