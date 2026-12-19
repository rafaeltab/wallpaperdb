import path from "node:path";
import { baseline } from "./baseline.ts";
import { check } from "./check.ts";
import { LimitFileSizeError } from "./error.ts";
import { help } from "./help.ts";
import { reporters, useColour } from "./reporters.ts";
import { packageVersion } from "./version.ts";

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

const shared = {
	"--quiet": "quiet",
	"-q": "quiet",
	"--include-ignored": "includeIgnored",
	"--ignore-invalid-paths": "ignoreInvalidPaths",
} as const;
const commands = {
	check: { ...shared, "--write": "write" },
	baseline: { ...shared, "--force": "force" },
} as const;
type Command = keyof typeof commands;
type Switch = {
	[C in Command]: (typeof commands)[C][keyof (typeof commands)[C]];
}[Command];

/** Where the output goes, which decides whether it's coloured. */
export interface Terminal {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly isTerminal: boolean;
}

/**
 * Runs `limit-file-size [check] [options] [files...]` or `limit-file-size
 * baseline create [options] [files...]`. Exits 1 for violations and 2 for
 * usage, configuration, Git or baseline-format errors.
 */
export function runCli(
	argv: readonly string[],
	cwd: string,
	terminal: Terminal = { env: {}, isTerminal: false },
): CliResult {
	const information = informationFlag(argv);
	if (information !== undefined) {
		return {
			exitCode: 0,
			stdout: information === "help" ? help : `${packageVersion}\n`,
			stderr: "",
		};
	}
	try {
		const invocation = parse(argv, cwd);
		const context = {
			writeCommand: writeCommand(argv),
			baselineFile:
				invocation.options.baselineFile ?? ".limit-file-size/baseline.json",
			quiet: invocation.quiet === true,
			colour: useColour(terminal.env, terminal.isTerminal),
		};
		if (invocation.command === "baseline") {
			const result = baseline({
				...invocation.options,
				force: invocation.force,
			});
			return { exitCode: 0, ...invocation.reporter.baseline(result, context) };
		}
		const result = check({ ...invocation.options, write: invocation.write });
		return {
			exitCode: result.ok ? 0 : 1,
			...invocation.reporter.check(result, context),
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
		quiet: switches.quiet,
		reporter: reporter(values.reporter ?? "pretty"),
	};
}

/** `--help` or `--version` anywhere before `--`, which skip everything else. */
function informationFlag(argv: readonly string[]) {
	const end = argv.indexOf("--");
	for (const argument of end === -1 ? argv : argv.slice(0, end)) {
		if (argument === "--help" || argument === "-h") return "help";
		if (argument === "--version" || argument === "-v") return "version";
	}
	return undefined;
}

/** The invocation with `--write` added after the command, quoted for a shell. */
function writeCommand(argv: readonly string[]) {
	const command = argv[0] === "check" ? 1 : 0;
	const words = [
		"limit-file-size",
		...argv.slice(0, command),
		"--write",
		...argv.slice(command),
	];
	return words.map(shellWord).join(" ");
}

function shellWord(word: string) {
	return /^[\w@%+=:,./-]+$/.test(word)
		? word
		: `'${word.replaceAll("'", "'\\''")}'`;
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
