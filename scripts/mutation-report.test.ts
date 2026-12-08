import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	type MutationReport,
	mutationComment,
	selectedReports,
} from "./mutation-report.ts";
import { functionalDetailTests } from "./test-tags.ts";

// Reports Stryker wrote for User and Gateway, cut down to two files each.
function fixture(name: string): MutationReport {
	return JSON.parse(
		readFileSync(
			join(import.meta.dirname, "fixtures/mutation-report", `${name}.json`),
			"utf8",
		),
	);
}

const user = { name: "user", directory: "apps/user", report: fixture("user") };
const gateway = {
	name: "gateway",
	directory: "apps/gateway",
	report: fixture("gateway"),
};
const tree = "https://github.com/example/wallpaperdb/blob/0a1b2c3";

function mutant(line: number, status: string, replacement?: string) {
	return {
		mutatorName: "ConditionalExpression",
		replacement,
		status,
		location: { start: { line, column: 1 }, end: { line, column: 6 } },
	};
}

function service(name: string, mutants: ReturnType<typeof mutant>[]) {
	const source = Array.from({ length: 400 }, () => "ready && go()").join("\n");
	return {
		name,
		directory: `apps/${name}`,
		report: { files: { "src/capabilities/decide.ts": { source, mutants } } },
	};
}

test(
	"lists a service's totals and every undetected mutant with a link to its line",
	functionalDetailTests,
	() => {
		const file = `${tree}/apps/user/src/capabilities/availability`;

		expect(mutationComment([user], { tree })).toBe(
			[
				"<!-- mutation-testing -->",
				"## Mutation testing",
				"",
				`Changes to capability code that no capability test detects. The testing skill says [which of them deserve a test](${tree}/.agents/skills/wallpaperdb/testing/SKILL.md#surviving-mutants).`,
				"",
				"| Service | Mutants | Detected | Survived | Uncovered |",
				"| --- | ---: | ---: | ---: | ---: |",
				"| user | 29 | 22 (76%) | 5 | 2 |",
				"",
				"### user",
				"",
				"<details>",
				"<summary><code>src/capabilities/availability/contract.ts</code>: 2 survived</summary>",
				"",
				`- [17](${file}/contract.ts#L17) StringLiteral: \`'wallpaperdb.user.AvailabilityProbe'\` → \`""\``,
				`- [38](${file}/contract.ts#L38) StringLiteral: \`'wallpaperdb.user.Availability'\` → \`""\``,
				"",
				"</details>",
				"",
				"<details>",
				"<summary><code>src/capabilities/availability/implementation.ts</code>: 3 survived, 2 uncovered</summary>",
				"",
				`- [9](${file}/implementation.ts#L9) StringLiteral: \`'user.health'\` → \`""\``,
				`- [18](${file}/implementation.ts#L18) StringLiteral: \`'healthy'\` → \`""\` (uncovered)`,
				`- [18](${file}/implementation.ts#L18) StringLiteral: \`'unhealthy'\` → \`""\` (uncovered)`,
				`- [21](${file}/implementation.ts#L21) ArithmeticOperator: \`(yield* Clock.currentTimeMillis) - started\` → \`(yield* Clock.currentTimeMillis) + started\``,
				`- [24](${file}/implementation.ts#L24) StringLiteral: \`'user.ready'\` → \`""\``,
				"",
				"</details>",
				"",
			].join("\n"),
		);
	},
);

test(
	"merges several services into one comment, in name order",
	functionalDetailTests,
	() => {
		const comment = mutationComment([user, gateway], { tree });

		expect(comment).toContain(
			[
				"| gateway | 37 | 28 (76%) | 9 | 0 |",
				"| user | 29 | 22 (76%) | 5 | 2 |",
				"",
				"### gateway",
			].join("\n"),
		);
		expect(comment).toContain(["</details>", "", "### user", ""].join("\n"));
		expect(comment.match(/^- \[/gm)).toHaveLength(16);
	},
);

test(
	"shows code that spans several lines on one, shortened",
	functionalDetailTests,
	() => {
		expect(mutationComment([gateway], { tree })).toContain(
			`- [14](${tree}/apps/gateway/src/capabilities/admission/contract.ts#L14) ObjectLiteral: \`{ reason: Schema.Literals(['disabled', 'unavailable', 'comm…\` → \`{}\``,
		);
	},
);

test("says so when no service is affected", functionalDetailTests, () => {
	expect(mutationComment([], { tree })).toBe(
		[
			"<!-- mutation-testing -->",
			"## Mutation testing",
			"",
			"No service with mutation testing is affected by this change.",
			"",
		].join("\n"),
	);
});

test(
	"lists line numbers without links when no repository tree is given",
	functionalDetailTests,
	() => {
		const comment = mutationComment([user]);

		expect(comment).toContain("- 9 StringLiteral: `'user.health'` → `\"\"`");
		expect(comment).toContain(
			"which of them deserve a test (.agents/skills/wallpaperdb/testing/SKILL.md)",
		);
		expect(comment).not.toContain("](");
	},
);

test(
	"counts timeouts as detected and leaves invalid and ignored mutants out",
	functionalDetailTests,
	() => {
		const comment = mutationComment([
			service("tags", [
				mutant(1, "Killed", "true"),
				mutant(2, "Timeout", "true"),
				mutant(3, "Survived", "true"),
				mutant(4, "RuntimeError", "true"),
				mutant(5, "CompileError", "true"),
				mutant(6, "Ignored", "true"),
			]),
		]);

		expect(comment).toContain("| tags | 3 | 2 (67%) | 1 | 0 |");
		expect(comment.match(/^- /gm)).toHaveLength(1);
	},
);

test(
	"shows only the totals of a service whose mutants are all detected",
	functionalDetailTests,
	() => {
		const comment = mutationComment([
			service("tags", [mutant(1, "Killed", "true")]),
			service("user", [mutant(1, "Survived", "true")]),
		]);

		expect(comment).toContain("| tags | 1 | 1 (100%) | 0 | 0 |");
		expect(comment).not.toContain("### tags");
		expect(comment).toContain("### user");
	},
);

test(
	"keeps code that contains backticks readable",
	functionalDetailTests,
	() => {
		const report = {
			files: {
				"src/capabilities/name.ts": {
					source: "const name = `Ada`;",
					mutants: [
						{
							mutatorName: "StringLiteral",
							replacement: "``",
							status: "Survived",
							location: {
								start: { line: 1, column: 14 },
								end: { line: 1, column: 19 },
							},
						},
						{
							mutatorName: "Removal",
							status: "Survived",
							location: {
								start: { line: 1, column: 7 },
								end: { line: 1, column: 11 },
							},
						},
					],
				},
			},
		};

		const comment = mutationComment([
			{ name: "user", directory: "apps/user", report },
		]);

		expect(comment).toContain("- 1 Removal: `name` → nothing");
		expect(comment).toContain("- 1 StringLiteral: `` `Ada` `` → ``` `` ```");
	},
);

test(
	"cuts each service's list off at its share of the limit and counts the rest",
	functionalDetailTests,
	() => {
		const survivors = Array.from({ length: 300 }, (_, index) =>
			mutant(index + 1, "Survived", "true"),
		);
		const limit = 4_000;

		const comment = mutationComment(
			[
				service("gateway", survivors),
				service("tags", survivors.slice(0, 3)),
				service("user", survivors),
			],
			{ tree, limit },
		);

		expect(comment.length).toBeLessThanOrEqual(limit);
		const listed = (name: string) =>
			comment
				.slice(comment.indexOf(`### ${name}`))
				.split("\n### ")[0]
				.match(/^- \[/gm)?.length ?? 0;
		expect(listed("tags")).toBe(3);
		expect(listed("gateway")).toBeGreaterThan(5);
		// A service that needs less than its share leaves the rest to later ones.
		expect(listed("user")).toBeGreaterThan(listed("gateway"));
		expect(comment).toContain(
			`${300 - listed("user")} more undetected mutants are in this service's mutation report.`,
		);
	},
);

test(
	"reads the reports of the services whose mutation task Turbo selected",
	functionalDetailTests,
	(t) => {
		const root = mkdtempSync(join(tmpdir(), "mutation-report-"));
		t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const reports = join(root, "apps/user/reports/mutation");
		mkdirSync(reports, { recursive: true });
		writeFileSync(join(reports, "mutation.json"), JSON.stringify(user.report));
		const task = { task: "test:mutation", directory: "apps/user" };

		expect(
			selectedReports(
				{
					tasks: [
						{ ...task, package: "@wallpaperdb/user", command: "stryker run" },
						// Turbo plans the task for every workspace, with or without the script.
						{
							task: "test:mutation",
							package: "@wallpaperdb/web",
							command: "<NONEXISTENT>",
							directory: "apps/web",
						},
						{
							task: "build",
							package: "@wallpaperdb/core",
							command: "tsc",
							directory: "packages/core",
						},
					],
				},
				root,
			),
		).toEqual([user]);
	},
);
