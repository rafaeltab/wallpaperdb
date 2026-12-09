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
	mutationSummary,
	selectedReports,
} from "./mutation-summary.ts";
import { functionalDetailTests } from "./test-tags.ts";

// Reports Stryker wrote for User and Gateway, cut down to two files each.
function fixture(name: string): MutationReport {
	return JSON.parse(
		readFileSync(
			join(import.meta.dirname, "fixtures/mutation-summary", `${name}.json`),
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
const header = [
	"| Service | Mutation score | Mutants | Killed | Survived | Uncovered | Timed out |",
	"| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
];

function mutant(line: number, status: string) {
	return {
		mutatorName: "ConditionalExpression",
		replacement: "true",
		status,
		location: { start: { line, column: 1 }, end: { line, column: 6 } },
	};
}

/** A service whose files each hold the given statuses, one mutant a line. */
function service(name: string, files: Record<string, string[]>) {
	const source = Array.from({ length: 400 }, () => "ready && go()").join("\n");
	return {
		name,
		directory: `apps/${name}`,
		report: {
			files: Object.fromEntries(
				Object.entries(files).map(([file, statuses]) => [
					`src/capabilities/${file}`,
					{
						source,
						mutants: statuses.map((status, index) => mutant(index + 1, status)),
					},
				]),
			),
		},
	};
}

const survivors = (total: number) =>
	Array.from({ length: total }, () => "Survived");

/** The mutants listed under each file of one service's section. */
function listed(summary: string, name: string) {
	const section = summary
		.slice(summary.indexOf(`### ${name}\n`))
		.split("\n### ")[0];
	return Object.fromEntries(
		section
			.split("<details>")
			.slice(1)
			.map((file) => [
				file.match(/<code>(.+)<\/code>/)?.[1],
				file.match(/^- /gm)?.length,
			]),
	);
}

test(
	"lists a service's totals and its surviving and uncovered mutants with links to their lines",
	functionalDetailTests,
	() => {
		const file = `${tree}/apps/user/src/capabilities/availability`;

		expect(mutationSummary([user], { tree })).toBe(
			[
				"<!-- mutation-testing -->",
				"## Mutation testing",
				"",
				`Changes to capability code that no capability test detects. The mutation testing skill says [which of them deserve a test](${tree}/.agents/skills/wallpaperdb/mutation-testing/SKILL.md#which-mutants-deserve-a-test).`,
				"",
				...header,
				"| user | 75% | 29 | 22 | 5 | 2 | 0 |",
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
	"merges several services, each with its own mutants, in name order",
	functionalDetailTests,
	() => {
		const summary = mutationSummary([user, gateway], { tree });

		expect(summary).toContain(
			[
				...header,
				"| gateway | 75% | 37 | 28 | 9 | 0 | 0 |",
				"| user | 75% | 29 | 22 | 5 | 2 | 0 |",
				"",
				"### gateway",
			].join("\n"),
		);
		expect(listed(summary, "gateway")).toEqual({
			"src/capabilities/admission/contract.ts": 6,
			"src/capabilities/availability/implementation.ts": 3,
		});
		expect(listed(summary, "user")).toEqual({
			"src/capabilities/availability/contract.ts": 2,
			"src/capabilities/availability/implementation.ts": 5,
		});
		const gatewayLink = `- [9](${tree}/apps/gateway/src/capabilities/availability/implementation.ts#L9) StringLiteral: \`'availability.health'\``;
		expect(summary.indexOf(gatewayLink)).toBeGreaterThan(0);
		expect(summary.indexOf(gatewayLink)).toBeLessThan(
			summary.indexOf("### user"),
		);
	},
);

test(
	"shows code that spans several lines on one, shortened",
	functionalDetailTests,
	() => {
		expect(mutationSummary([gateway], { tree })).toContain(
			`- [14](${tree}/apps/gateway/src/capabilities/admission/contract.ts#L14) ObjectLiteral: \`{ reason: Schema.Literals(['disabled', 'unavailable', 'comm…\` → \`{}\``,
		);
	},
);

test("says so when no service is affected", functionalDetailTests, () => {
	expect(mutationSummary([], { tree })).toBe(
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
		const summary = mutationSummary([user]);

		expect(summary).toContain("- 9 StringLiteral: `'user.health'` → `\"\"`");
		expect(summary).toContain(
			"which of them deserve a test (.agents/skills/wallpaperdb/mutation-testing/SKILL.md)",
		);
		expect(summary).not.toContain("](");
	},
);

test(
	"scores explicit kills only and leaves invalid and ignored mutants out",
	functionalDetailTests,
	() => {
		const summary = mutationSummary([
			service("tags", {
				"decide.ts": [
					"Killed",
					"Killed",
					"Killed",
					"Killed",
					"Timeout",
					"Survived",
					"RuntimeError",
					"CompileError",
					"Ignored",
				],
			}),
		]);

		// 4 of 6 is 66.6…%: a timeout is not a kill, and the score rounds down.
		expect(summary).toContain("| tags | 66% | 6 | 4 | 1 | 0 | 1 |");
		expect(listed(summary, "tags")).toEqual({
			"src/capabilities/decide.ts": 1,
		});
	},
);

test(
	"leaves the score empty when no mutant of a service was evaluated",
	functionalDetailTests,
	() => {
		expect(
			mutationSummary([service("tags", { "decide.ts": ["Ignored"] })]),
		).toContain("| tags |  | 0 | 0 | 0 | 0 | 0 |");
	},
);

test(
	"shows only the totals of a service with no surviving or uncovered mutant",
	functionalDetailTests,
	() => {
		const summary = mutationSummary([
			service("tags", { "decide.ts": ["Killed"] }),
			service("user", { "decide.ts": ["Survived"] }),
		]);

		expect(summary).toContain("| tags | 100% | 1 | 1 | 0 | 0 | 0 |");
		expect(summary).not.toContain("### tags");
		expect(summary).toContain("### user");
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

		const summary = mutationSummary([
			{ name: "user", directory: "apps/user", report },
		]);

		expect(summary).toContain("- 1 Removal: `name` → nothing");
		expect(summary).toContain("- 1 StringLiteral: `` `Ada` `` → ``` `` ```");
	},
);

test(
	"cuts each service's list off at its share of the limit and counts the rest",
	functionalDetailTests,
	() => {
		const large = {
			"admit.ts": survivors(10),
			"decide.ts": survivors(100),
			"project.ts": survivors(50),
		};
		const limit = 4_000;
		const complete = "https://github.com/example/wallpaperdb/actions/runs/7";

		const summary = mutationSummary(
			[
				service("gateway", large),
				service("tags", { "decide.ts": survivors(3) }),
				service("user", large),
			],
			{ limit, complete },
		);

		expect(summary.length).toBeLessThanOrEqual(limit);
		// The cut falls inside decide.ts; project.ts is left out whole.
		expect(listed(summary, "gateway")).toEqual({
			"src/capabilities/admit.ts": 10,
			"src/capabilities/decide.ts": 20,
		});
		expect(listed(summary, "tags")).toEqual({
			"src/capabilities/decide.ts": 3,
		});
		// tags needs less than a third; both larger services share what it leaves.
		expect(listed(summary, "user")).toEqual({
			"src/capabilities/admit.ts": 10,
			"src/capabilities/decide.ts": 20,
		});
		const more = (omitted: number) =>
			`Not shown: ${omitted} more, in the [complete summary](${complete}).`;
		expect(summary).toContain(`${more(130)}\n\n### tags`);
		expect(summary.endsWith(`${more(130)}\n`)).toBe(true);
	},
);

test(
	"points to the service's report for the rest when there is no complete summary",
	functionalDetailTests,
	() => {
		const summary = mutationSummary(
			[service("user", { "decide.ts": survivors(100) })],
			{ limit: 2_000 },
		);

		const shown = listed(summary, "user")["src/capabilities/decide.ts"] ?? 0;
		expect(shown).toBeGreaterThan(0);
		expect(summary).toContain(
			`Not shown: ${100 - shown} more, in this service's mutation report.`,
		);
	},
);

test(
	"leaves a summary whole when it fits the limit exactly",
	functionalDetailTests,
	() => {
		const whole = mutationSummary([user, gateway], { tree });

		expect(
			mutationSummary([user, gateway], { tree, limit: whole.length }),
		).toBe(whole);
		expect(
			mutationSummary([user, gateway], { tree, limit: whole.length - 1 }),
		).toContain("Not shown: ");
	},
);

test("refuses a limit that is not a number", functionalDetailTests, () => {
	expect(() => mutationSummary([user], { limit: Number.NaN })).toThrow(
		"The summary's limit is not a number",
	);
});

test("lists every mutant when no limit is given", functionalDetailTests, () => {
	const summary = mutationSummary([
		service("user", { "decide.ts": survivors(400) }),
	]);

	expect(listed(summary, "user")).toEqual({
		"src/capabilities/decide.ts": 400,
	});
	expect(summary).not.toContain("Not shown");
});

test(
	"reads the reports of the services whose mutation task Turbo selected",
	functionalDetailTests,
	(t) => {
		const root = mkdtempSync(join(tmpdir(), "mutation-summary-"));
		t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		const reports = join(root, "apps/user/reports/mutation");
		mkdirSync(reports, { recursive: true });
		writeFileSync(join(reports, "mutation.json"), JSON.stringify(user.report));

		expect(
			selectedReports(
				{
					tasks: [
						{
							task: "test:mutation",
							package: "@wallpaperdb/user",
							command: "stryker run",
							directory: "apps/user",
						},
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

test(
	"names the service to mutation-test when a selected service has no report",
	functionalDetailTests,
	(t) => {
		const root = mkdtempSync(join(tmpdir(), "mutation-summary-"));
		t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));

		expect(() =>
			selectedReports(
				{
					tasks: [
						{
							task: "test:mutation",
							package: "@wallpaperdb/gateway",
							command: "stryker run",
							directory: "apps/gateway",
						},
					],
				},
				root,
			),
		).toThrow(
			"No mutation report for gateway. Run make test-mutation PACKAGE=gateway first.",
		);
	},
);
