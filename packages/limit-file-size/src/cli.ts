import path from "node:path";
import { type BaselineResult, baseline } from "./baseline.ts";
import { type CheckResult, check } from "./check.ts";
import { LimitFileSizeError } from "./error.ts";

export interface CliResult {
	readonly exitCode: 0 | 1 | 2;
	readonly stdout: string;
	readonly stderr: string;
}

const valueOptions = {
	"--max-characters": "maxCharacters",
	"--max-lines": "maxLines",
	"--root": "root",
	"--baseline-file": "baselineFile",
	"--reporter": "reporter",
} as const;
type ValueOption = (typeof valueOptions)[keyof typeof valueOptions];

const selectionSwitches = {
	"--include-ignored": "includeIgnored",
	"--ignore-invalid-paths": "ignoreInvalidPaths",
} as const;
const commands = {
	check: { "--write": "write", ...selectionSwitches },
	baseline: { "--force": "force", ...selectionSwitches },
} as const;
type Command = keyof typeof commands;
type Switch = {
	[C in Command]: (typeof commands)[C][keyof (typeof commands)[C]];
}[Command];

interface Reporter {
	check(result: CheckResult): string;
	baseline(result: BaselineResult, baselineFile: string): string;
}

const json = (indent?: number): Reporter => ({
	check: (result) => `${JSON.stringify(result, null, indent)}\n`,
	baseline: (result) => `${JSON.stringify(result, null, indent)}\n`,
});
const readable: Reporter = { check: describe, baseline: describeBaseline };
const reporters: Record<string, Reporter> = {
	json: json(),
	"json-pretty": json(2),
	pretty: readable,
	text: readable,
};

/**
 * Runs `limit-file-size [check] [options] [files...]` or `limit-file-size
 * baseline create [options] [files...]`. Exits 1 for violations and 2 for
 * usage, configuration, Git or baseline-format errors.
 */
export function runCli(argv: readonly string[], cwd: string): CliResult {
	try {
		const invocation = parse(argv, cwd);
		if (invocation.command === "baseline") {
			const result = baseline({
				...invocation.options,
				force: invocation.force,
			});
			return {
				exitCode: 0,
				stdout: invocation.reporter.baseline(
					result,
					invocation.options.baselineFile ?? ".limit-file-size/baseline.json",
				),
				stderr: "",
			};
		}
		const result = check({ ...invocation.options, write: invocation.write });
		return {
			exitCode: result.ok ? 0 : 1,
			stdout: invocation.reporter.check(result),
			stderr: "",
		};
	} catch (error) {
		// Any failure exits 2, so it can't be mistaken for violations.
		return {
			exitCode: 2,
			stdout: "",
			stderr: `limit-file-size: ${error instanceof LimitFileSizeError ? error.message : String(error)}\n`,
		};
	}
}

function parse(argv: readonly string[], cwd: string) {
	const { command, rest } = splitCommand(argv);
	const values: Partial<Record<ValueOption, string>> = {};
	const switches: Partial<Record<Switch, boolean>> = {};
	const files: string[] = [];
	for (let index = 0; index < rest.length; index++) {
		const argument = rest[index];
		if (argument === "--") {
			files.push(...rest.slice(index + 1));
			break;
		}
		if (!argument.startsWith("-")) {
			files.push(argument);
			continue;
		}
		const separator = argument.indexOf("=");
		const flag = separator === -1 ? argument : argument.slice(0, separator);
		const switchName = switchOption(command, flag);
		if (switchName !== undefined) {
			if (separator !== -1) {
				throw new LimitFileSizeError(`${flag} doesn't take a value`);
			}
			switches[switchName] = true;
			continue;
		}
		const value =
			separator === -1 ? rest[++index] : argument.slice(separator + 1);
		values[optionName(flag)] = requireValue(flag, value);
	}
	return {
		command,
		options: {
			root: path.resolve(cwd, values.root ?? "."),
			maxCharacters: parseLimit("--max-characters", values.maxCharacters),
			maxLines: parseLimit("--max-lines", values.maxLines),
			baselineFile: values.baselineFile,
			files: files.length === 0 ? undefined : files,
			includeIgnored: switches.includeIgnored,
			ignoreInvalidPaths: switches.ignoreInvalidPaths,
		},
		write: switches.write,
		force: switches.force,
		reporter: reporter(values.reporter ?? "pretty"),
	};
}

function splitCommand(argv: readonly string[]): {
	command: Command;
	rest: readonly string[];
} {
	if (argv[0] === "check") return { command: "check", rest: argv.slice(1) };
	if (argv[0] !== "baseline") return { command: "check", rest: argv };
	if (argv[1] !== "create") {
		throw new LimitFileSizeError(
			`Unknown baseline command ${argv[1] ?? "(none)"}; use baseline create`,
		);
	}
	return { command: "baseline", rest: argv.slice(2) };
}

function switchOption(command: Command, flag: string): Switch | undefined {
	const switches: Record<string, Switch> = commands[command];
	return Object.hasOwn(switches, flag) ? switches[flag] : undefined;
}

function optionName(flag: string) {
	if (isValueFlag(flag)) return valueOptions[flag];
	throw new LimitFileSizeError(`Unknown option ${flag}`);
}

function isValueFlag(flag: string): flag is keyof typeof valueOptions {
	return Object.hasOwn(valueOptions, flag);
}

function requireValue(flag: string, value: string | undefined) {
	if (value === undefined || value === "") {
		throw new LimitFileSizeError(`${flag} needs a value`);
	}
	return value;
}

function parseLimit(flag: string, value: string | undefined) {
	if (value === undefined) return undefined;
	if (!/^\d+$/.test(value)) {
		throw new LimitFileSizeError(
			`${flag} must be a non-negative integer, got ${value}`,
		);
	}
	return Number(value);
}

function reporter(name: string) {
	const report = Object.hasOwn(reporters, name) ? reporters[name] : undefined;
	if (report === undefined) {
		throw new LimitFileSizeError(
			`--reporter must be one of ${Object.keys(reporters).join(", ")}, got ${name}`,
		);
	}
	return report;
}

function describe(result: CheckResult) {
	const lines = result.warnings.map((warning) => `Warning: ${warning}`);
	for (const violation of result.violations) {
		const { path, metric, size } = violation;
		lines.push(
			violation.reason === "baseline"
				? `${path}: ${size} ${metric}, over its baseline of ${violation.recorded}`
				: `${path}: ${size} ${metric}, over the limit of ${violation.limit}`,
		);
	}
	const tightenable = plural(result.tightenable.length, "baseline value");
	if (result.written) {
		lines.push(`Wrote the baseline, tightening ${tightenable}.`);
	} else if (result.tightenable.length > 0) {
		lines.push(`${tightenable} can be tightened; run again with --write.`);
	}
	const files = plural(result.checked, "file");
	lines.push(
		result.ok
			? `Checked ${files}: no violations.`
			: `Checked ${files}: ${result.violations.length} over a limit.`,
	);
	return `${lines.join("\n")}\n`;
}

function describeBaseline(result: BaselineResult, baselineFile: string) {
	const lines = result.warnings.map((warning) => `Warning: ${warning}`);
	lines.push(
		result.written
			? `Wrote ${baselineFile} with ${plural(result.changes.length, "changed value")}.`
			: `${baselineFile} is already up to date.`,
	);
	return `${lines.join("\n")}\n`;
}

function plural(count: number, noun: string) {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
