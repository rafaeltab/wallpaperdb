// Summarizes the surviving and uncovered mutants in the Stryker JSON reports
// of the services Turbo selects:
//   turbo run test:mutation --dry=json | node scripts/mutation-summary.ts
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface Position {
	line: number;
	column: number;
}

interface Mutant {
	mutatorName: string;
	replacement?: string;
	status: string;
	location: { start: Position; end: Position };
}

/** The part of a Stryker JSON report (mutation testing report schema) used here. */
export interface MutationReport {
	files: Record<string, { source: string; mutants: Mutant[] }>;
}

export interface ServiceReport {
	name: string;
	/** The service's directory, relative to the repository root. */
	directory: string;
	report: MutationReport;
}

export interface SummaryOptions {
	/** URL of the repository tree at the evaluated commit; file links start here. */
	tree?: string;
	/** Most characters the summary may take, for a GitHub comment. */
	limit?: number;
	/** URL of the summary without a limit, for the mutants a limit leaves out. */
	complete?: string;
}

// The workflow finds its earlier comment by this first line
// (.github/workflows/ci.yml).
const marker = "<!-- mutation-testing -->";

// Stryker's statuses by their TESTING_GLOSSARY.md terms, in column order.
// Invalid evaluations and ignored mutants are left out.
const columns = {
	Killed: "Killed",
	Survived: "Survived",
	NoCoverage: "Uncovered",
	Timeout: "Timed out",
};
const listed: Record<string, string> = {
	Survived: "survived",
	NoCoverage: "uncovered",
};
// Links to this skill's "Which mutants deserve a test" heading.
const guidance = ".agents/skills/wallpaperdb/mutation-testing/SKILL.md";

function count(mutants: Mutant[], status: string) {
	return mutants.filter((mutant) => mutant.status === status).length;
}

function code(text: string) {
	const line = text.replace(/\s+/g, " ").trim();
	const short = line.length > 60 ? `${line.slice(0, 59)}…` : line;
	const backticks = short.match(/`+/g) ?? [];
	if (backticks.length === 0) return `\`${short}\``;
	const fence = "`".repeat(Math.max(...backticks.map((run) => run.length)) + 1);
	return `${fence} ${short} ${fence}`;
}

function original(lines: string[], { start, end }: Mutant["location"]) {
	const text = lines.slice(start.line - 1, end.line);
	text[text.length - 1] = text[text.length - 1].slice(0, end.column - 1);
	text[0] = text[0].slice(start.column - 1);
	return text.join("\n");
}

function totalsRow({ name, report }: ServiceReport) {
	const mutants = Object.values(report.files).flatMap((file) => file.mutants);
	const totals = Object.keys(columns).map((status) => count(mutants, status));
	const evaluated = totals.reduce((sum, total) => sum + total, 0);
	const killed = count(mutants, "Killed");
	// Rounded down, so 100% means every evaluated mutant was killed.
	const score =
		evaluated === 0 ? "" : `${Math.floor((100 * killed) / evaluated)}%`;
	return `| ${[name, score, evaluated, ...totals].join(" | ")} |`;
}

interface FileSection {
	summary: string;
	mutants: string[];
}

function fileSections(
	{ directory, report }: ServiceReport,
	tree: string | undefined,
): FileSection[] {
	return Object.entries(report.files)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([file, { source, mutants }]) => {
			const lines = source.split("\n");
			const remaining = mutants
				.filter(({ status }) => status in listed)
				.sort(
					(left, right) =>
						left.location.start.line - right.location.start.line ||
						left.location.start.column - right.location.start.column,
				);
			const totals = Object.entries(listed)
				.map(([status, label]) => [count(remaining, status), label] as const)
				.filter(([total]) => total > 0)
				.map(([total, label]) => `${total} ${label}`);
			return {
				summary: `<code>${file}</code>: ${totals.join(", ")}`,
				mutants: remaining.map((mutant) => {
					const { line } = mutant.location.start;
					const position = tree
						? `[${line}](${tree}/${directory}/${file}#L${line})`
						: `${line}`;
					const replacement = mutant.replacement
						? code(mutant.replacement)
						: "nothing";
					const uncovered =
						mutant.status === "NoCoverage" ? ` (${listed.NoCoverage})` : "";
					return `- ${position} ${mutant.mutatorName}: ${code(original(lines, mutant.location))} → ${replacement}${uncovered}`;
				}),
			};
		})
		.filter(({ mutants }) => mutants.length > 0);
}

function omission(omitted: number, complete: string | undefined) {
	const where = complete
		? `the [complete summary](${complete})`
		: "this service's mutation report";
	return `Not shown: ${omitted} more, in ${where}.`;
}

/** One service's surviving and uncovered mutants, cut off at the budget. */
function serviceSection(
	service: ServiceReport,
	{ tree, complete }: SummaryOptions,
	budget: number,
) {
	const parts = [`### ${service.name}`, ""];
	// Leaves room for the line that counts what was cut off.
	let length = parts[0].length + 2 + omission(99_999, complete).length + 2;
	let omitted = 0;
	for (const { summary, mutants } of fileSections(service, tree)) {
		const head = ["<details>", `<summary>${summary}</summary>`, ""];
		const tail = ["", "</details>", ""];
		const frame = [...head, ...tail].join("\n").length + 1;
		const kept: string[] = [];
		for (const mutant of mutants) {
			if (omitted > 0 || length + frame + mutant.length + 1 > budget) omitted++;
			else {
				kept.push(mutant);
				length += mutant.length + 1;
			}
		}
		if (kept.length === 0) continue;
		parts.push(...head, ...kept, ...tail);
		length += frame;
	}
	if (omitted > 0) parts.push(omission(omitted, complete), "");
	return parts.length > 2 ? `${parts.join("\n")}\n` : "";
}

/**
 * The summary for the services a change affects: totals for each service, then
 * every mutant its capability tests leave surviving or uncovered.
 */
export function mutationSummary(
	services: ServiceReport[],
	options: SummaryOptions = {},
): string {
	const { tree, limit = Number.POSITIVE_INFINITY } = options;
	if (Number.isNaN(limit))
		throw new Error("The summary's limit is not a number");
	const heading = [marker, "## Mutation testing", ""];
	if (services.length === 0)
		return [
			...heading,
			"No service with mutation testing is affected by this change.",
			"",
		].join("\n");
	const ordered = [...services].sort((left, right) =>
		left.name.localeCompare(right.name),
	);
	const skill = tree
		? `[which of them deserve a test](${tree}/${guidance}#which-mutants-deserve-a-test)`
		: `which of them deserve a test (${guidance})`;
	let summary = [
		...heading,
		`Changes to capability code that no capability test detects. The mutation testing skill says ${skill}.`,
		"",
		`| Service | Mutation score | Mutants | ${Object.values(columns).join(" | ")} |`,
		`| --- |${" ---: |".repeat(Object.keys(columns).length + 2)}`,
		...ordered.map(totalsRow),
		"",
		"",
	].join("\n");
	// Smaller sections take their share first, so the room they leave goes to
	// the larger ones whatever their names.
	// Trimming the summary's last line break frees one character.
	let room = limit - summary.length + 1;
	const sections = new Map<ServiceReport, string>();
	ordered
		.map((service) => ({
			service,
			whole: serviceSection(service, options, Number.POSITIVE_INFINITY),
		}))
		.sort((left, right) => left.whole.length - right.whole.length)
		.forEach(({ service, whole }, index, all) => {
			const share = room / (all.length - index);
			const section =
				whole.length <= share ? whole : serviceSection(service, options, share);
			sections.set(service, section);
			room -= section.length;
		});
	summary += ordered.map((service) => sections.get(service)).join("");
	return `${summary.trimEnd()}\n`;
}

interface TurboPlan {
	tasks: {
		task: string;
		package: string;
		command: string;
		directory: string;
	}[];
}

/** Reads the reports of the services whose `test:mutation` task Turbo selected. */
export function selectedReports(
	plan: TurboPlan,
	root: string,
): ServiceReport[] {
	return plan.tasks
		.filter(
			({ task, command }) =>
				task === "test:mutation" && command !== "<NONEXISTENT>",
		)
		.map(({ package: scoped, directory }) => {
			const name = scoped.replace(/^@[^/]+\//, "");
			const report = join(root, directory, "reports/mutation/mutation.json");
			if (!existsSync(report))
				throw new Error(
					`No mutation report for ${name}. Run make test-mutation PACKAGE=${name} first.`,
				);
			return {
				name,
				directory,
				report: JSON.parse(readFileSync(report, "utf8")),
			};
		});
}

if (import.meta.main) {
	const plan: TurboPlan = JSON.parse(readFileSync(0, "utf8"));
	const limit = process.env.MUTATION_SUMMARY_LIMIT;
	process.stdout.write(
		mutationSummary(selectedReports(plan, resolve(import.meta.dirname, "..")), {
			tree: process.env.MUTATION_SUMMARY_TREE,
			limit: limit ? Number(limit) : undefined,
			complete: process.env.MUTATION_SUMMARY_COMPLETE,
		}),
	);
}
