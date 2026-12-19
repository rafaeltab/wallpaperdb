import path from "node:path";
import { type CheckOptions, type CheckResult, check } from "./check.ts";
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
	"--reporter": "reporter",
} as const;
type ValueOption = (typeof valueOptions)[keyof typeof valueOptions];

const reporters: Record<string, (result: CheckResult) => string> = {
	json: (result) => `${JSON.stringify(result)}\n`,
	"json-pretty": (result) => `${JSON.stringify(result, null, 2)}\n`,
	pretty: describe,
	text: describe,
};

/**
 * Runs `limit-file-size [check] [options] [files...]`. Exits 1 for
 * violations and 2 for usage, configuration or Git errors.
 */
export function runCli(argv: readonly string[], cwd: string): CliResult {
	try {
		const { options, report } = parse(
			argv[0] === "check" ? argv.slice(1) : argv,
			cwd,
		);
		const result = check(options);
		return { exitCode: result.ok ? 0 : 1, stdout: report(result), stderr: "" };
	} catch (error) {
		// Any failure exits 2, so it can't be mistaken for violations.
		return {
			exitCode: 2,
			stdout: "",
			stderr: `limit-file-size: ${describeFailure(error)}\n`,
		};
	}
}

function describeFailure(error: unknown) {
	if (error instanceof LimitFileSizeError) return error.message;
	return error instanceof Error
		? (error.stack ?? error.message)
		: String(error);
}

function parse(argv: readonly string[], cwd: string) {
	const values: Partial<Record<ValueOption, string>> = {};
	const files: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		if (argument === "--") {
			files.push(...argv.slice(index + 1));
			break;
		}
		if (!argument.startsWith("-")) {
			files.push(argument);
			continue;
		}
		const separator = argument.indexOf("=");
		const flag = separator === -1 ? argument : argument.slice(0, separator);
		const value =
			separator === -1 ? argv[++index] : argument.slice(separator + 1);
		values[optionName(flag)] = requireValue(flag, value);
	}
	const options: CheckOptions = {
		root: path.resolve(cwd, values.root ?? "."),
		maxCharacters: parseLimit("--max-characters", values.maxCharacters),
		maxLines: parseLimit("--max-lines", values.maxLines),
		files: files.length === 0 ? undefined : files,
	};
	return { options, report: reporter(values.reporter ?? "pretty") };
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
	const lines = result.violations.map(
		({ path, metric, size, limit }) =>
			`${path}: ${size} ${metric}, over the limit of ${limit}`,
	);
	const files = `${result.checked} ${result.checked === 1 ? "file" : "files"}`;
	lines.push(
		result.ok
			? `Checked ${files}: no violations.`
			: `Checked ${files}: ${result.violations.length} over a limit.`,
	);
	return `${lines.join("\n")}\n`;
}
