import { expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Diagnostic {
	category: string;
	message: string;
	location?: {
		path?: string;
		start?: { line: number; column: number };
		end?: { line: number; column: number };
	};
	[key: string]: unknown;
}

export interface LintCase {
	source: string;
	filename?: string;
	files?: Record<string, string>;
}

const require = createRequire(import.meta.url);
const workspace = fileURLToPath(new URL("../", import.meta.url));
export const repository = fileURLToPath(new URL("../../../", import.meta.url));
const biomePackageJson = require.resolve("@biomejs/biome/package.json");
const biomeWrapper = join(dirname(biomePackageJson), "bin/biome");

const PLATFORM_BINARIES: Record<string, Record<string, string>> = {
	win32: {
		x64: "@biomejs/cli-win32-x64/biome.exe",
		arm64: "@biomejs/cli-win32-arm64/biome.exe",
	},
	darwin: {
		x64: "@biomejs/cli-darwin-x64/biome",
		arm64: "@biomejs/cli-darwin-arm64/biome",
	},
	linux: {
		x64: "@biomejs/cli-linux-x64/biome",
		arm64: "@biomejs/cli-linux-arm64/biome",
	},
	"linux-musl": {
		x64: "@biomejs/cli-linux-x64-musl/biome",
		arm64: "@biomejs/cli-linux-arm64-musl/biome",
	},
	android: {
		x64: "@biomejs/cli-android-x64/biome",
		arm64: "@biomejs/cli-android-arm64/biome",
	},
};

function isMuslLinux(): boolean {
	if (process.platform !== "linux") return false;
	try {
		const output = execFileSync("ldd", ["--version"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return output.includes("musl");
	} catch (error) {
		const stderr =
			error && typeof error === "object" && "stderr" in error
				? String(error.stderr ?? "")
				: "";
		return stderr.includes("musl");
	}
}

function detectBiomeCommand(): { command: string; prefixArgs: string[] } {
	const biomeRequire = createRequire(biomePackageJson);
	const platformKey = isMuslLinux() ? "linux-musl" : process.platform;
	const candidate =
		process.env.BIOME_BINARY ?? PLATFORM_BINARIES[platformKey]?.[process.arch];
	if (candidate) {
		try {
			return { command: biomeRequire.resolve(candidate), prefixArgs: [] };
		} catch {
			// Fall back to Biome's Node wrapper when the platform binary isn't directly resolvable.
		}
	}
	return { command: process.execPath, prefixArgs: [biomeWrapper] };
}

export const biomeCommand = detectBiomeCommand();

export function lintRule(
	sources: readonly (string | LintCase)[],
	rule: string,
): Diagnostic[][] {
	return lint(sources).map((diagnostics) =>
		diagnostics.filter((d) => d.message.startsWith(`${rule}:`)),
	);
}

export function lint(sources: readonly (string | LintCase)[]): Diagnostic[][];
export function lint(
	source: string,
	files?: Record<string, string>,
	filename?: string,
	reporter?: "json",
): Diagnostic[];
export function lint(
	source: string,
	files: Record<string, string>,
	filename: string,
	reporter: "terminal",
): string;
export function lint(
	source: string | readonly (string | LintCase)[],
	files: Record<string, string> = {},
	filename = "example.test.ts",
	reporter = "json",
) {
	const directory = mkdtempSync(join(tmpdir(), "biome-test-rules-"));
	try {
		const config = JSON.parse(
			readFileSync(join(workspace, "test-correctness.json"), "utf8"),
		);
		config.linter = { rules: { preset: "none" } };
		config.plugins = config.plugins.map((plugin: { path: string }) => ({
			...plugin,
			path: join(workspace, plugin.path),
		}));
		writeFileSync(join(directory, "biome.json"), JSON.stringify(config));
		symlinkSync(
			join(workspace, "node_modules"),
			join(directory, "node_modules"),
		);
		const isBatch = typeof source !== "string";
		const cases: LintCase[] = isBatch
			? source.map((entry) =>
					typeof entry === "string"
						? { source: entry, filename, files }
						: entry,
				)
			: [{ source, filename, files }];
		expect(cases.length).toBeGreaterThan(0);
		const filenames = cases.map((entry, index) => {
			const entryFilename = entry.filename ?? filename;
			return isBatch ? join(`case-${index}`, entryFilename) : entryFilename;
		});
		for (const [index, entry] of cases.entries()) {
			const target = filenames[index];
			mkdirSync(dirname(join(directory, target)), { recursive: true });
			writeFileSync(join(directory, target), entry.source);
			const entryFiles = entry.files ?? {};
			for (const [path, content] of Object.entries(entryFiles)) {
				const fileTarget = isBatch ? join(`case-${index}`, path) : path;
				mkdirSync(dirname(join(directory, fileTarget)), { recursive: true });
				writeFileSync(join(directory, fileTarget), content);
			}
		}
		const result = spawnSync(
			biomeCommand.command,
			[
				...biomeCommand.prefixArgs,
				"lint",
				...(reporter === "json" ? ["--reporter=json"] : []),
				...(isBatch ? ["--max-diagnostics=none"] : []),
				...filenames,
			],
			{
				cwd: directory,
				encoding: "utf8",
				timeout: 30_000,
				maxBuffer: 16 * 1024 * 1024,
			},
		);
		expect(result.error).toBe(undefined);
		expect(
			result.status === 0 || result.status === 1,
			result.stderr,
		).toBeTruthy();
		if (reporter !== "json") return result.stdout + result.stderr;
		expect(result.stdout, result.stderr).toBeTruthy();
		const report: {
			diagnostics: Diagnostic[];
			summary: {
				changed: number;
				unchanged: number;
				skipped: number;
				diagnosticsNotPrinted: number;
			};
		} = JSON.parse(result.stdout);
		expect(
			!report.diagnostics.some((d) => /Rule .* errored:/.test(d.message)),
			JSON.stringify(report.diagnostics),
		).toBeTruthy();
		if (!isBatch) return report.diagnostics;
		expect(report.summary.changed + report.summary.unchanged).toBe(
			cases.length,
		);
		expect(report.summary.skipped).toBe(0);
		expect(report.summary.diagnosticsNotPrinted).toBe(0);
		const grouped = new Map<string, Diagnostic[]>(
			filenames.map((name) => [name, []]),
		);
		for (const diagnostic of report.diagnostics) {
			const group = grouped.get(diagnostic.location?.path ?? "");
			if (!group)
				throw new Error(`Unmapped diagnostic: ${JSON.stringify(diagnostic)}`);
			group.push(diagnostic);
		}
		return filenames.map((name) => grouped.get(name) ?? []);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export interface RepositoryLint {
	checked: number;
	diagnostics: ReadonlyMap<string, Diagnostic[]>;
}

// Lints repository-relative fixture files in one Biome run against copies of
// every tracked biome.json, so root overrides and workspace files.includes apply.
export function lintRepository(
	files: Readonly<Record<string, string>>,
): RepositoryLint {
	const directory = mkdtempSync(join(tmpdir(), "biome-repository-"));
	try {
		const configs = execFileSync(
			"git",
			["ls-files", "--", "biome.json", "*/biome.json"],
			{ cwd: repository, encoding: "utf8" },
		)
			.split("\n")
			.filter(Boolean);
		for (const file of [
			".gitignore",
			"packages/biome-test-rules/test-correctness.json",
			...configs,
		]) {
			mkdirSync(dirname(join(directory, file)), { recursive: true });
			copyFileSync(join(repository, file), join(directory, file));
		}
		symlinkSync(
			join(workspace, "src"),
			join(directory, "packages/biome-test-rules/src"),
		);
		symlinkSync(
			join(repository, "node_modules"),
			join(directory, "node_modules"),
		);
		const paths = Object.keys(files);
		expect(paths.length).toBeGreaterThan(0);
		for (const [path, source] of Object.entries(files)) {
			mkdirSync(dirname(join(directory, path)), { recursive: true });
			writeFileSync(join(directory, path), source);
		}
		const result = spawnSync(
			biomeCommand.command,
			[
				...biomeCommand.prefixArgs,
				"lint",
				"--reporter=json",
				"--max-diagnostics=none",
				"--no-errors-on-unmatched",
				...paths,
			],
			{
				cwd: directory,
				encoding: "utf8",
				timeout: 60_000,
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		expect(result.error).toBe(undefined);
		expect(
			result.status === 0 || result.status === 1,
			result.stderr,
		).toBeTruthy();
		const report: {
			diagnostics: Diagnostic[];
			summary: {
				changed: number;
				unchanged: number;
				diagnosticsNotPrinted: number;
			};
		} = JSON.parse(result.stdout);
		expect(report.summary.diagnosticsNotPrinted).toBe(0);
		const grouped = new Map<string, Diagnostic[]>(
			paths.map((path) => [path, []]),
		);
		for (const diagnostic of report.diagnostics) {
			const group = grouped.get(diagnostic.location?.path ?? "");
			if (!group)
				throw new Error(`Unmapped diagnostic: ${JSON.stringify(diagnostic)}`);
			group.push(diagnostic);
		}
		return {
			checked: report.summary.changed + report.summary.unchanged,
			diagnostics: grouped,
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
