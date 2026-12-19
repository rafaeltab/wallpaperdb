import type { BaselineResult } from "./baseline.ts";
import type { CheckResult, Violation } from "./check.ts";

export interface Output {
	readonly stdout: string;
	readonly stderr: string;
}

export interface ReportContext {
	/** The command that applies the tightenable entries. */
	readonly writeCommand: string;
	readonly baselineFile: string;
	readonly quiet: boolean;
	readonly colour: boolean;
}

export interface Reporter {
	check(result: CheckResult, context: ReportContext): Output;
	baseline(result: BaselineResult, context: ReportContext): Output;
}

/** Where the text reporters print each part of a check. */
interface Layout {
	readonly violations: (violations: Violation[], style: Style) => string[];
	/** Prints warnings, hints and the summary to stderr instead of stdout. */
	readonly notesToStderr: boolean;
	readonly summary: boolean;
	readonly coloured: boolean;
}

type Style = Record<
	"bold" | "red" | "green" | "yellow" | "cyan",
	(text: string) => string
>;

const ansi = (open: number, close: number) => (text: string) =>
	`\u001b[${open}m${text}\u001b[${close}m`;
const coloured: Style = {
	bold: ansi(1, 22),
	red: ansi(31, 39),
	green: ansi(32, 39),
	yellow: ansi(33, 39),
	cyan: ansi(36, 39),
};
const plain: Style = {
	bold: String,
	red: String,
	green: String,
	yellow: String,
	cyan: String,
};

const json = (indent?: number): Reporter => ({
	check: (result) => output(`${JSON.stringify(result, null, indent)}\n`),
	baseline: (result) => output(`${JSON.stringify(result, null, indent)}\n`),
});

/** The reporters by name. Only the JSON ones are a stable contract. */
export const reporters: Record<string, Reporter> = {
	pretty: readable({
		violations: grouped,
		notesToStderr: false,
		summary: true,
		coloured: true,
	}),
	text: readable({
		violations: (violations) => violations.map((v) => `${v.path}: ${why(v)}`),
		notesToStderr: true,
		summary: false,
		coloured: false,
	}),
	json: json(),
	"json-pretty": json(2),
};

/**
 * Whether to colour output: `FORCE_COLOR` decides when set, as in Node, then a
 * non-empty `NO_COLOR` turns colour off, and otherwise a terminal turns it on.
 */
export function useColour(
	env: Readonly<Record<string, string | undefined>>,
	isTerminal: boolean,
) {
	const force = env.FORCE_COLOR;
	if (force !== undefined) return force !== "0" && force !== "false";
	if (env.NO_COLOR) return false;
	return isTerminal;
}

function readable(layout: Layout): Reporter {
	return {
		check(result, context) {
			const style = layout.coloured && context.colour ? coloured : plain;
			const shown = layout.violations(result.violations, style);
			const notes = context.quiet ? [] : checkNotes(result, context, style);
			if (!context.quiet && layout.summary) {
				notes.push(summary(result, style));
			}
			if (layout.notesToStderr) return output(lines(shown), lines(notes));
			const blank = shown.length > 0 && notes.length > 0 ? [""] : [];
			return output(lines([...shown, ...blank, ...notes]));
		},
		baseline(result, context) {
			if (context.quiet) return output("");
			const style = layout.coloured && context.colour ? coloured : plain;
			const file = style.bold(context.baselineFile);
			const outcome = result.written
				? `${style.green("Wrote")} ${file} with ${plural(result.changes.length, "changed value")}.`
				: `${file} is already up to date.`;
			const notes = warnings(result.warnings, style);
			if (layout.notesToStderr) return output(lines([outcome]), lines(notes));
			return output(lines([...notes, outcome]));
		},
	};
}

function grouped(violations: Violation[], style: Style) {
	const shown: string[] = [];
	let previous: string | undefined;
	for (const violation of violations) {
		if (violation.path !== previous) shown.push(style.bold(violation.path));
		previous = violation.path;
		shown.push(`  ${style.red(why(violation))}`);
	}
	return shown;
}

function why(violation: Violation) {
	const { metric, size } = violation;
	return violation.reason === "baseline"
		? `${size} ${metric}, over its baseline of ${violation.recorded}`
		: `${size} ${metric}, over the limit of ${violation.limit}`;
}

function checkNotes(result: CheckResult, context: ReportContext, style: Style) {
	const notes = warnings(result.warnings, style);
	const values = plural(result.tightenable.length, "baseline value");
	if (result.written) {
		notes.push(`Wrote the baseline, tightening ${values}.`);
	} else if (result.tightenable.length > 0) {
		notes.push(
			`${values} can be tightened; run again with --write: ${style.cyan(context.writeCommand)}`,
		);
	}
	return notes;
}

function warnings(texts: string[], style: Style) {
	return texts.map((warning) => `${style.yellow("Warning:")} ${warning}`);
}

function summary(result: CheckResult, style: Style) {
	const checked = `Checked ${plural(result.checked, "file")}:`;
	if (result.ok) return `${checked} ${style.green("no violations")}.`;
	const files = new Set(result.violations.map((v) => v.path)).size;
	const found = `${plural(result.violations.length, "violation")} in ${plural(files, "file")}`;
	return `${checked} ${style.bold(style.red(found))}.`;
}

function lines(texts: string[]) {
	return texts.map((text) => `${text}\n`).join("");
}

function output(stdout: string, stderr = ""): Output {
	return { stdout, stderr };
}

function plural(count: number, noun: string) {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
