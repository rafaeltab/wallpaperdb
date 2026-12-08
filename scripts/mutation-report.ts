// Summarizes the mutants that capability tests leave undetected, from the
// Stryker JSON reports of the services Turbo selects:
//   turbo run test:mutation --dry=json | node scripts/mutation-report.ts
import { readFileSync } from "node:fs";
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

export interface CommentOptions {
	/** URL of the repository tree at the evaluated commit; file links start here. */
	tree?: string;
	/** Most characters the comment may take; GitHub rejects longer comments. */
	limit?: number;
}

/** Identifies the comment so later pushes update it in place. */
export const commentMarker = "<!-- mutation-testing -->";

const undetectedStatuses: Record<string, string> = {
	Survived: "survived",
	NoCoverage: "uncovered",
};
const detectedStatuses = ["Killed", "Timeout"];
const guidance = ".agents/skills/wallpaperdb/testing/SKILL.md";

function count(mutants: Mutant[], ...statuses: string[]) {
	return mutants.filter(({ status }) => statuses.includes(status)).length;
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

function counts(mutants: Mutant[]) {
	return Object.entries(undetectedStatuses)
		.map(([status, label]) => [count(mutants, status), label] as const)
		.filter(([total]) => total > 0)
		.map(([total, label]) => `${total} ${label}`)
		.join(", ");
}

function totalsRow({ name, report }: ServiceReport) {
	const mutants = Object.values(report.files).flatMap((file) => file.mutants);
	const detected = count(mutants, ...detectedStatuses);
	const survived = count(mutants, "Survived");
	const uncovered = count(mutants, "NoCoverage");
	const valid = detected + survived + uncovered;
	const share =
		valid === 0 ? "" : ` (${Math.round((100 * detected) / valid)}%)`;
	return `| ${name} | ${valid} | ${detected}${share} | ${survived} | ${uncovered} |`;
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
			const undetected = mutants
				.filter(({ status }) => status in undetectedStatuses)
				.sort(
					(left, right) =>
						left.location.start.line - right.location.start.line ||
						left.location.start.column - right.location.start.column,
				);
			return {
				summary: `<code>${file}</code>: ${counts(undetected)}`,
				mutants: undetected.map((mutant) => {
					const { line } = mutant.location.start;
					const position = tree
						? `[${line}](${tree}/${directory}/${file}#L${line})`
						: `${line}`;
					const replacement = mutant.replacement
						? code(mutant.replacement)
						: "nothing";
					const uncovered =
						mutant.status === "NoCoverage" ? " (uncovered)" : "";
					return `- ${position} ${mutant.mutatorName}: ${code(original(lines, mutant.location))} → ${replacement}${uncovered}`;
				}),
			};
		})
		.filter(({ mutants }) => mutants.length > 0);
}

/** One service's undetected mutants, cut off once they would pass the budget. */
function serviceSection(
	service: ServiceReport,
	tree: string | undefined,
	budget: number,
) {
	const parts = [`### ${service.name}`, ""];
	// Leaves room for the line that counts what was cut off.
	let length = parts[0].length + 2 + 80;
	let omitted = 0;
	for (const { summary, mutants } of fileSections(service, tree)) {
		const head = ["<details>", `<summary>${summary}</summary>`, ""];
		const tail = ["", "</details>", ""];
		const frame = [...head, ...tail].join("\n").length + 1;
		const listed: string[] = [];
		for (const mutant of mutants) {
			if (omitted > 0 || length + frame + mutant.length + 1 > budget) omitted++;
			else {
				listed.push(mutant);
				length += mutant.length + 1;
			}
		}
		if (listed.length === 0) continue;
		parts.push(...head, ...listed, ...tail);
		length += frame;
	}
	if (omitted > 0)
		parts.push(
			`${omitted} more undetected mutants are in this service's mutation report.`,
			"",
		);
	return parts.length > 2 ? `${parts.join("\n")}\n` : "";
}

/**
 * The pull request comment for the services a change affects: totals for each
 * service, then every mutant its capability tests leave undetected.
 */
export function mutationComment(
	services: ServiceReport[],
	{ tree, limit = 60_000 }: CommentOptions = {},
): string {
	const heading = [commentMarker, "## Mutation testing", ""];
	if (services.length === 0)
		return [
			...heading,
			"No service with mutation testing is affected by this change.",
			"",
		].join("\n");
	const ordered = [...services].sort((left, right) =>
		left.name.localeCompare(right.name),
	);
	const rules = tree
		? `[which of them deserve a test](${tree}/${guidance}#surviving-mutants)`
		: `which of them deserve a test (${guidance})`;
	let comment = [
		...heading,
		`Changes to capability code that no capability test detects. The testing skill says ${rules}.`,
		"",
		"| Service | Mutants | Detected | Survived | Uncovered |",
		"| --- | ---: | ---: | ---: | ---: |",
		...ordered.map(totalsRow),
		"",
		"",
	].join("\n");
	ordered.forEach((service, index) => {
		const budget = (limit - comment.length) / (ordered.length - index);
		comment += serviceSection(service, tree, budget);
	});
	return `${comment.trimEnd()}\n`;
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
		.map(({ package: name, directory }) => ({
			name: name.replace(/^@[^/]+\//, ""),
			directory,
			report: JSON.parse(
				readFileSync(
					join(root, directory, "reports/mutation/mutation.json"),
					"utf8",
				),
			),
		}));
}

if (import.meta.main) {
	const plan: TurboPlan = JSON.parse(readFileSync(0, "utf8"));
	const root = resolve(import.meta.dirname, "..");
	const tree = process.env.MUTATION_REPORT_TREE;
	process.stdout.write(
		mutationComment(
			selectedReports(plan, root),
			// Only a comment on GitHub has a size limit.
			tree ? { tree } : { limit: Number.POSITIVE_INFINITY },
		),
	);
}
