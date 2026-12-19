import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LimitFileSizeError } from "./error.ts";
import { type Config, isRecord, validateConfig } from "./options.ts";

export interface LoadConfigOptions {
	/** Where the upward search starts. Defaults to the working directory. */
	readonly cwd?: string;
	/** A config file, relative to `cwd`, used instead of searching. */
	readonly path?: string;
}

export interface LoadedConfig {
	/** The config file. */
	readonly path: string;
	/** The config's `root`, resolved against the config's directory. */
	readonly root: string;
	readonly config: Config;
}

const extensions = ["ts", "mts", "cts", "js", "mjs", "cjs", "json", "jsonc"];
const configNames = extensions.map(
	(extension) => `limit-file-size.config.${extension}`,
);

/** Types a config file's default export. */
export function defineConfig(config: Config): Config {
	return config;
}

/**
 * Loads the config file at `path`, or else the nearest
 * `limit-file-size.config.*` found searching upward from `cwd`. Returns null
 * when there is none. Throws a `LimitFileSizeError` when the file can't be
 * loaded or two config files share a directory.
 */
export async function loadConfig(
	options: LoadConfigOptions = {},
): Promise<LoadedConfig | null> {
	const cwd = path.resolve(options.cwd ?? ".");
	const filename =
		options.path === undefined
			? findConfig(cwd)
			: path.resolve(cwd, options.path);
	if (filename === undefined) return null;
	const config = await readConfig(filename);
	const root = path.resolve(path.dirname(filename), config.root ?? ".");
	return { path: filename, root, config };
}

function findConfig(start: string) {
	for (let directory = start; ; directory = path.dirname(directory)) {
		const found = configNames.filter((name) =>
			fs.existsSync(path.join(directory, name)),
		);
		if (found.length > 1) {
			throw new LimitFileSizeError(
				`Found ${found.join(" and ")} in ${directory}; keep one config file`,
			);
		}
		if (found.length === 1) return path.join(directory, found[0]);
		if (path.dirname(directory) === directory) return undefined;
	}
}

async function readConfig(filename: string): Promise<Config> {
	if (!fs.existsSync(filename)) {
		throw new LimitFileSizeError(`The config ${filename} doesn't exist`);
	}
	const config = await readSettings(filename);
	if (!isRecord(config)) {
		throw new LimitFileSizeError(`The config ${filename} must hold an object`);
	}
	validateConfig(config);
	return config;
}

function readSettings(filename: string): Promise<unknown> {
	if (/\.jsonc?$/.test(filename)) {
		return Promise.resolve(parseJsonc(readText(filename), filename));
	}
	return importConfig(filename);
}

function readText(filename: string) {
	try {
		return fs.readFileSync(filename, "utf8");
	} catch (error) {
		throw new LimitFileSizeError(
			`Cannot read the config ${filename}: ${describe(error)}`,
		);
	}
}

async function importConfig(filename: string): Promise<unknown> {
	try {
		const module = await import(pathToFileURL(filename).href);
		return module.default;
	} catch (error) {
		throw new LimitFileSizeError(
			`Cannot load the config ${filename}: ${describe(error)}`,
		);
	}
}

/**
 * Parses JSON that may hold comments and trailing commas, but no other
 * JSON5 syntax.
 */
function parseJsonc(text: string, filename: string): unknown {
	try {
		return JSON.parse(stripJsonc(text));
	} catch (error) {
		throw new LimitFileSizeError(
			`The config ${filename} is not valid JSONC: ${describe(error)}`,
		);
	}
}

const string = /"(?:[^"\\]|\\.)*"/.source;
const comments = new RegExp(`${string}|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, "g");
const trailingCommas = new RegExp(`${string}|,(?=\\s*[}\\]])`, "g");

/** Drops comments, then trailing commas, outside strings. */
function stripJsonc(text: string) {
	return text
		.replace(comments, (token) => (token.startsWith('"') ? token : " "))
		.replace(trailingCommas, (token) => (token === "," ? "" : token));
}

function describe(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}
