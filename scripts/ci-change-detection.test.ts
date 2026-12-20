import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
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

// A workflow skipped by a path filter leaves its required checks pending, so
// every workflow runs and each job skips itself instead.
test.each([
	["ci", "code"],
	["e2e", "code"],
	["readme-links", "markdown"],
])(
	"%s runs on every change and gates each job on the %s change filter",
	functionalDetailTests,
	(name, filter) => {
		const { triggers, jobs } = workflow(name);
		expect(triggers).not.toMatch(/^\s+paths(?:-ignore)?:/m);

		const changes = jobs.get("changes");
		expect(changes).toMatch(/uses: dorny\/paths-filter@/);
		expect(changes).toMatch(/^ {6}pull-requests: read$/m);
		expect(changes).toMatch(
			new RegExp(
				`^ {6}${filter}: \\$\\{\\{ .*steps\\.filter\\.outputs\\.${filter} == 'true'`,
				"m",
			),
		);

		const gated = [...jobs].filter(([job]) => job !== "changes");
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

test(
	"the code filter matches every changed file except markdown",
	functionalDetailTests,
	() => {
		for (const name of ["ci", "e2e"]) {
			const changes = workflow(name).jobs.get("changes");
			expect(changes).toMatch(/predicate-quantifier: every/);
			expect(changes).toMatch(
				/^ {12}code:\n {14}- '\*\*'\n {14}- '!\*\*\/\*\.md'\n/m,
			);
		}
	},
);

test(
	"the markdown filter matches changed markdown files",
	functionalDetailTests,
	() => {
		const changes = workflow("readme-links").jobs.get("changes");
		expect(changes).toMatch(/^ {12}markdown:\n {14}- '\*\*\/\*\.md'\n/m);
	},
);

test(
	"a manual CI run checks everything without detecting changes",
	functionalDetailTests,
	() => {
		for (const name of ["ci", "e2e"]) {
			const changes = workflow(name).jobs.get("changes");
			expect(changes).toMatch(
				/^ {6}code: \$\{\{ github\.event_name == 'workflow_dispatch' \|\| /m,
			);
		}
	},
);
