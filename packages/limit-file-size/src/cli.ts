import path from "node:path";
import { baseline } from "./baseline.ts";
import { check } from "./check.ts";
import { loadConfig } from "./config.ts";
import { LimitFileSizeError } from "./error.ts";
import { help } from "./help.ts";
import type { BaselineFormat, Config, Scope } from "./options.ts";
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
	"--baseline-format": "baselineFormat",
	"--config": "config",
	"-c": "config",
	"--reporter": "reporter",
} as const;
type ValueOption = (typeof valueOptions)[keyof typeof valueOptions];

const shared = {
	"--quiet": "quiet",
	"-q": "quiet",
	"--include-ignored": "includeIgnored",
	"--ignore-invalid-paths": "ignoreInvalidPaths",
	"--no-config": "noConfig",
} as const;
const commands = {
	check: {
		...shared,
		"--write": "write",
		"--all": "all",
		"--staged": "staged",
	},
	baseline: { ...shared, "--force": "force" },
} as const;
type Command = keyof typeof commands;
type Switch = {
	[C in Command]: (typeof commands)[C][keyof (typeof commands)[C]];
}[Command];

/**
 * The environment, such as GITHUB_BASE_REF and the colour settings, and
 * whether the output goes to a terminal.
 */
export interface Terminal {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly isTerminal: boolean;
}

/**
 * Runs `limit-file-size [check] [options] [files...]` or `limit-file-size
 * baseline create [options] [files...]`. Exits 1 for violations and 2 for
 * usage, configuration, Git or baseline-format errors.
 */
export async function runCli(
	argv: readonly string[],
	cwd: string,
	terminal: Terminal = { env: {}, isTerminal: false },
): Promise<CliResult> {
	const information = informationFlag(argv);
	if (information !== undefined) {
		return {
			exitCode: 0,
			stdout: information === "help" ? help : `${packageVersion}\n`,
			stderr: "",
		};
	}
	try {
		const invocation = await configure(parse(argv, terminal.env), cwd);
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
		const result = check({
			...invocation.options,
			scope: invocation.scope,
			write: invocation.write,
		});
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

type Invocation = ReturnType<typeof parse>;

/**
 * Applies the config file to the parsed flags. Flags override its values and
 * positional patterns replace its top-level `files`.
 */
async function configure(invocation: Invocation, cwd: string) {
	const { flags, config: configPath, noConfig } = invocation;
	if (noConfig && configPath !== undefined) {
		throw new LimitFileSizeError("Use either --config or --no-config");
	}
	const loaded = noConfig ? null : await loadConfig({ cwd, path: configPath });
	const defined = Object.fromEntries(
		Object.entries(flags).filter(([, value]) => value !== undefined),
	);
	const options: Config = { ...loaded?.config, ...defined };
	const root =
		flags.root === undefined
			? (loaded?.root ?? cwd)
			: path.resolve(cwd, flags.root);
	return { ...invocation, options: { ...options, root } };
}

function parse(
	argv: readonly string[],
	environment: Readonly<Record<string, string | undefined>>,
) {
	const { command, rest } = splitCommand(argv);
	const values: Partial<Record<ValueOption, string>> = {};
	const switches: Partial<Record<Switch, boolean>> = {};
	const files: string[] = [];
	const scopes: Scope[] = [];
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
		if (command === "check" && flag === "--since") {
			const since = sinceRef(rest, index, environment);
			scopes.push({ since: since.ref });
			index = since.index;
			continue;
		}
		const switchName = switchOption(command, flag);
		if (switchName !== undefined) {
			if (separator !== -1) {
				throw new LimitFileSizeError(`${flag} doesn't take a value`);
			}
			switches[switchName] = true;
			if (switchName === "all" || switchName === "staged") {
				scopes.push(switchName);
			}
			continue;
		}
		const value =
			separator === -1 ? rest[++index] : argument.slice(separator + 1);
		values[optionName(flag)] = requireValue(flag, value);
	}
	return { command, ...invocation(values, switches, files, scopes) };
}

function invocation(
	values: Partial<Record<ValueOption, string>>,
	switches: Partial<Record<Switch, boolean>>,
	files: string[],
	scopes: readonly Scope[],
) {
	return {
		flags: {
			root: values.root,
			maxCharacters: parseLimit("--max-characters", values.maxCharacters),
			maxLines: parseLimit("--max-lines", values.maxLines),
			baselineFile: values.baselineFile,
			baselineFormat: parseFormat(values.baselineFormat),
			files: files.length === 0 ? undefined : files,
			includeIgnored: switches.includeIgnored,
			ignoreInvalidPaths: switches.ignoreInvalidPaths,
		},
		config: values.config,
		noConfig: switches.noConfig === true,
		scope: onlyScope(scopes),
		write: switches.write,
		force: switches.force,
		quiet: switches.quiet,
		reporter: reporter(values.reporter ?? "pretty"),
	};
}

/**
 * Reads `--since[=ref]` at `index`. The ref is optional, so a following
 * option isn't taken as one, and it defaults to `origin/$GITHUB_BASE_REF`.
 */
function sinceRef(
	argv: readonly string[],
	index: number,
	environment: Readonly<Record<string, string | undefined>>,
) {
	const argument = argv[index];
	if (argument.startsWith("--since=")) {
		return { ref: requireValue("--since", argument.slice(8)), index };
	}
	const next = argv[index + 1];
	if (next !== undefined && !next.startsWith("-")) {
		return { ref: next, index: index + 1 };
	}
	return { ref: defaultBase(environment), index };
}

function defaultBase(
	environment: Readonly<Record<string, string | undefined>>,
) {
	const base = environment.GITHUB_BASE_REF;
	if (base === undefined || base === "") {
		throw new LimitFileSizeError(
			"--since needs a ref when GITHUB_BASE_REF isn't set",
		);
	}
	return `origin/${base}`;
}

function onlyScope(scopes: readonly Scope[]) {
	if (scopes.length > 1) {
		throw new LimitFileSizeError(
			"Give only one of --all, --staged and --since",
		);
	}
	return scopes[0];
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

function parseFormat(value: string | undefined): BaselineFormat | undefined {
	if (value === undefined || value === "pretty" || value === "compact") {
		return value;
	}
	throw new LimitFileSizeError(
		`--baseline-format must be pretty or compact, got ${value}`,
	);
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
