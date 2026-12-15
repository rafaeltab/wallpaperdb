import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { serviceCompositionTests } from "./test-tags.ts";

interface BiomeDiagnostic {
	category: string;
	message: string;
	location?: {
		path?: string;
		start?: { line: number; column: number };
		end?: { line: number; column: number };
	};
}

interface BiomeJsonResult {
	status: number | null;
	target: string;
	checked: number;
	skipped: number;
	diagnostics: BiomeDiagnostic[];
}

interface BiomeTerminalResult {
	status: number | null;
	target: string;
	output: string;
}

interface FixtureLintRequest {
	workspaceDir: string;
	relativePath: string;
	source: string;
	allowUnmatched?: boolean;
}

const require = createRequire(import.meta.url);
const repository = fileURLToPath(new URL("../", import.meta.url));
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

const biomeCommand = detectBiomeCommand();

const workspaceConfigs = [
	"apps/asset/biome.json",
	"apps/factory/biome.json",
	"apps/gateway/biome.json",
	"apps/ingestor/biome.json",
	"apps/variant-generator/biome.json",
	"apps/web/biome.json",
	"apps/web-e2e/biome.json",
	"packages/auth/biome.json",
	"packages/config/biome.json",
	"packages/connections/biome.json",
	"packages/crap-typescript-core/biome.json",
	"packages/factory-adapter-git/biome.json",
	"packages/factory-adapter-github/biome.json",
	"packages/factory-adapter-store/biome.json",
	"packages/factory-adapter-t3/biome.json",
	"packages/factory-capabilities/biome.json",
	"packages/factory-http-contract/biome.json",
	"packages/factory-platform/biome.json",
	"packages/factory-frontend/biome.json",
	"packages/factory-test-fixtures/biome.json",
	"packages/istanbul-lib-coverage/biome.json",
	"packages/openapi/biome.json",
	"packages/react-muuri/biome.json",
	"packages/telemetry/biome.json",
	"packages/test-utils/biome.json",
	"packages/testcontainers/biome.json",
	"packages/url-ipv4-resolver/biome.json",
];

function createFixtureWorkspace() {
	const directory = mkdtempSync(join(tmpdir(), "biome-boundary-rules-"));
	for (const file of [
		".gitignore",
		"biome.json",
		"packages/biome-test-rules/test-correctness.json",
		...workspaceConfigs,
	]) {
		mkdirSync(dirname(join(directory, file)), { recursive: true });
		copyFileSync(join(repository, file), join(directory, file));
	}
	symlinkSync(
		join(repository, "packages/biome-test-rules/src"),
		join(directory, "packages/biome-test-rules/src"),
	);
	symlinkSync(
		join(repository, "node_modules"),
		join(directory, "node_modules"),
	);
	return directory;
}

function lintFixture(
	request: FixtureLintRequest & { reporter?: "json" },
): BiomeJsonResult;
function lintFixture(
	request: FixtureLintRequest & { reporter: "terminal" },
): BiomeTerminalResult;
function lintFixture({
	workspaceDir,
	relativePath,
	source,
	reporter = "json",
	allowUnmatched = false,
}: FixtureLintRequest & { reporter?: "json" | "terminal" }):
	| BiomeJsonResult
	| BiomeTerminalResult {
	const directory = createFixtureWorkspace();
	try {
		const cwd = join(directory, workspaceDir);
		const absoluteFile = join(cwd, relativePath);
		mkdirSync(dirname(absoluteFile), { recursive: true });
		writeFileSync(absoluteFile, source);
		const result = spawnSync(
			biomeCommand.command,
			[
				...biomeCommand.prefixArgs,
				"lint",
				...(allowUnmatched ? ["--no-errors-on-unmatched"] : []),
				...(reporter === "json" ? ["--reporter=json"] : []),
				relativePath,
			],
			{
				cwd,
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
		if (reporter === "terminal") {
			return {
				status: result.status,
				target: relativePath,
				output: result.stdout + result.stderr,
			};
		}
		expect(result.stdout, result.stderr).toBeTruthy();
		const report: {
			diagnostics: BiomeDiagnostic[];
			summary: { changed: number; unchanged: number; skipped: number };
		} = JSON.parse(result.stdout);
		return {
			status: result.status,
			target: relativePath,
			checked: report.summary.changed + report.summary.unchanged,
			skipped: report.summary.skipped,
			diagnostics: report.diagnostics,
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("non-null assertion boundary rule", serviceCompositionTests, () => {
	test.each([
		[
			"backend capability source",
			"apps/asset",
			"src/capabilities/example/handler.ts",
		],
		["react-muuri source", "packages/react-muuri", "src/example.ts"],
		["composition root", "apps/factory", "src/composition/example.ts"],
		["factory v2 demo entry point", "apps/factory", "src/http/v2/demo.ts"],
		["web-e2e verify entry point", "apps/web-e2e", "src/verify-environment.ts"],
		["config env parser", "packages/config", "src/utils/env-parser.ts"],
		[
			"factory-test-fixtures source",
			"packages/factory-test-fixtures",
			"src/example.ts",
		],
		["repository script", "scripts", "example.ts"],
	] as const)(
		"rejects non-null assertion in %s with actionable diagnostic and location",
		(_, workspaceDir, relativePath) => {
			const source =
				"export function size(value?: string) { return value!.length; }\n";
			const json = lintFixture({
				workspaceDir,
				relativePath,
				source,
				reporter: "json",
			});
			expect(json.status).toBe(1);
			expect(json.checked).toBe(1);
			expect(json.skipped).toBe(0);
			const match = json.diagnostics.find(
				(diagnostic) => diagnostic.category === "lint/style/noNonNullAssertion",
			);
			expect(match).toBeDefined();
			expect(match?.location?.path).toBe(json.target);
			expect(match?.location?.start).toEqual({ line: 1, column: 47 });

			const terminal = lintFixture({
				workspaceDir,
				relativePath,
				source,
				reporter: "terminal",
			});
			expect(terminal.status).toBe(1);
			expect(terminal.output).toContain(`${terminal.target}:1:47`);
			expect(terminal.output).toMatch(/Forbidden non-null assertion/);
			expect(terminal.output).toMatch(/optional chaining|if statement/);
		},
	);

	test("accepts explicit narrowing and optional chaining in production code", () => {
		const source = [
			"export function guarded(value?: string) {",
			"  if (value === undefined) return 0;",
			"  return value.length;",
			"}",
			"export function chained(value?: string) {",
			"  return value?.length ?? 0;",
			"}",
			"",
		].join("\n");
		const result = lintFixture({
			workspaceDir: "apps/asset",
			relativePath: "src/capabilities/example/handler.ts",
			source,
		});
		expect(result.status).toBe(0);
		expect(result.checked).toBe(1);
		expect(result.skipped).toBe(0);
		expect(result.diagnostics).toStrictEqual([]);
	});

	test.each([
		["unit test file", "apps/asset", "test/example.test.ts"],
		["test helper file", "apps/asset", "test/helpers/fixture.ts"],
		["colocated spec file", "apps/asset", "src/example.spec.ts"],
		[
			"vendored crap-typescript-core source",
			"packages/crap-typescript-core",
			"src/utils.ts",
		],
	] as const)(
		"allows non-null assertion in linted %s",
		(_, workspaceDir, relativePath) => {
			const source =
				"export function size(value?: string) { return value!.length; }\n";
			const result = lintFixture({ workspaceDir, relativePath, source });
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.skipped).toBe(0);
			expect(
				result.diagnostics.filter(
					(diagnostic) =>
						diagnostic.category === "lint/style/noNonNullAssertion",
				),
			).toStrictEqual([]);
		},
	);

	test("excludes vendored istanbul-lib-coverage source via documented workspace boundary", () => {
		const source =
			"export function size(value?: string) { return value!.length; }\n";
		const result = lintFixture({
			workspaceDir: "packages/istanbul-lib-coverage",
			relativePath: "src/example.ts",
			source,
			allowUnmatched: true,
		});
		expect(result.status).toBe(0);
		expect(result.checked).toBe(0);
		expect(result.diagnostics).toStrictEqual([]);
	});
});

describe("process.env placement boundary rule", serviceCompositionTests, () => {
	test.each([
		[
			"backend capability source",
			"apps/asset",
			"src/capabilities/example/handler.ts",
		],
		[
			"factory GitHub adapter source",
			"packages/factory-adapter-github",
			"src/example.ts",
		],
		["shared connections source", "packages/connections", "src/example.ts"],
		[
			"config schema module outside env-parser",
			"packages/config",
			"src/schemas/example.ts",
		],
		["web frontend TSX entry point", "apps/web", "src/main.tsx"],
		[
			"factory frontend TSX entry point",
			"packages/factory-frontend",
			"src/main.tsx",
		],
		["nested src/scripts source", "apps/asset", "src/scripts/sneaky.ts"],
		[
			"capability *.config.ts file",
			"apps/asset",
			"src/capabilities/example/policy.config.ts",
		],
		[
			"non-CLI coverage-tools module",
			"packages/coverage-tools",
			"src/other.mts",
		],
	] as const)(
		"rejects process.env read in %s with actionable diagnostic and location",
		(_, workspaceDir, relativePath) => {
			const source =
				"export function readKey() { return process.env.API_KEY; }\n";
			const json = lintFixture({
				workspaceDir,
				relativePath,
				source,
				reporter: "json",
			});
			expect(json.status).toBe(1);
			expect(json.checked).toBe(1);
			expect(json.skipped).toBe(0);
			const match = json.diagnostics.find(
				(diagnostic) => diagnostic.category === "lint/style/noProcessEnv",
			);
			expect(match).toBeDefined();
			expect(match?.location?.path).toBe(json.target);
			expect(match?.location?.start).toEqual({ line: 1, column: 36 });

			const terminal = lintFixture({
				workspaceDir,
				relativePath,
				source,
				reporter: "terminal",
			});
			expect(terminal.status).toBe(1);
			expect(terminal.output).toContain(`${terminal.target}:1:36`);
			expect(terminal.output).toMatch(/Don't use process\.env/);
			expect(terminal.output).toMatch(/centralized configuration/);
		},
	);

	test("accepts typed configuration passed inward in production code", () => {
		const source =
			"export function readKey(config: { apiKey: string }) { return config.apiKey; }\n";
		const result = lintFixture({
			workspaceDir: "apps/asset",
			relativePath: "src/capabilities/example/handler.ts",
			source,
		});
		expect(result.status).toBe(0);
		expect(result.checked).toBe(1);
		expect(result.skipped).toBe(0);
		expect(result.diagnostics).toStrictEqual([]);
	});

	test.each([
		["app config loader", "apps/asset", "src/config.ts"],
		["config package env parser", "packages/config", "src/utils/env-parser.ts"],
		[
			"composition root directory",
			"apps/factory",
			"src/composition/example.ts",
		],
		["bootstrap composition root", "apps/asset", "src/bootstrap.ts"],
		["backend executable entry point", "apps/asset", "src/index.mts"],
		["factory executable entry point", "apps/factory", "src/main.ts"],
		["factory v2 demo entry point", "apps/factory", "src/http/v2/demo.ts"],
		["web-e2e verify entry point", "apps/web-e2e", "src/verify-environment.ts"],
		[
			"coverage-tools CLI entry point",
			"packages/coverage-tools",
			"src/crap.mts",
		],
		["root scripts workspace", "scripts", "example.ts"],
		["app scripts directory", "apps/asset", "scripts/example.ts"],
		[
			"factory-frontend scripts directory",
			"packages/factory-frontend",
			"scripts/example.ts",
		],
		["drizzle config", "apps/asset", "drizzle.config.ts"],
		["esbuild config", "apps/asset", "esbuild.config.ts"],
		["web vite config", "apps/web", "vite.config.ts"],
		[
			"factory-frontend vite config",
			"packages/factory-frontend",
			"vite.config.ts",
		],
		["playwright config", "apps/web-e2e", "playwright.config.ts"],
		["vitest-config package", "packages/vitest-config", "src/index.ts"],
		["test-logger package", "packages/test-logger", "src/index.ts"],
		[
			"factory-test-fixtures package",
			"packages/factory-test-fixtures",
			"src/example.ts",
		],
		["test file", "apps/asset", "test/example.test.ts"],
		["test fixture helper", "apps/asset", "test/fixtures/helper.ts"],
		["colocated spec file", "apps/asset", "src/example.spec.ts"],
		[
			"vendored crap-typescript-core source",
			"packages/crap-typescript-core",
			"src/utils.ts",
		],
	] as const)(
		"allows process.env in linted permitted boundary: %s",
		(_, workspaceDir, relativePath) => {
			expect(existsSync(join(repository, workspaceDir)), workspaceDir).toBe(
				true,
			);
			const source =
				"export function readKey() { return process.env.API_KEY; }\n";
			const result = lintFixture({ workspaceDir, relativePath, source });
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.skipped).toBe(0);
			expect(
				result.diagnostics.filter(
					(diagnostic) => diagnostic.category === "lint/style/noProcessEnv",
				),
			).toStrictEqual([]);
		},
	);

	test("allows process.env in linted permitted boundary: vitest config", () => {
		const source = [
			'import { defineNativeConfig } from "@wallpaperdb/vitest-config";',
			"export default defineNativeConfig({ test: { env: { KEY: process.env.API_KEY ?? '' } } });",
			"",
		].join("\n");
		const result = lintFixture({
			workspaceDir: "apps/ingestor",
			relativePath: "vitest.config.ts",
			source,
		});
		expect(result.status).toBe(0);
		expect(result.checked).toBe(1);
		expect(result.skipped).toBe(0);
		expect(
			result.diagnostics.filter(
				(diagnostic) => diagnostic.category === "lint/style/noProcessEnv",
			),
		).toStrictEqual([]);
	});
});

describe(
	"unchecked type assertion boundary rule",
	serviceCompositionTests,
	() => {
		const unchecked =
			"export function parse(input: unknown) { return input as { id: string }; }\n";
		const pluginErrors = (diagnostics: BiomeDiagnostic[]) =>
			diagnostics.filter(
				(diagnostic) =>
					diagnostic.category === "plugin" &&
					diagnostic.message.startsWith("noTypeAssertion:"),
			);

		test.each([
			[
				"backend capability source",
				"apps/asset",
				"src/capabilities/example/handler.ts",
			],
			["composition root", "apps/factory", "src/composition/example.ts"],
			["frontend TSX component", "apps/web", "src/components/example.tsx"],
			[
				"factory frontend TSX component",
				"packages/factory-frontend",
				"src/canvas/example.tsx",
			],
			["shared connections source", "packages/connections", "src/example.ts"],
			[
				"factory platform source",
				"packages/factory-platform",
				"src/example.ts",
			],
			["repository script", "scripts", "example.ts"],
		] as const)(
			"rejects unchecked as <Type> assertion in %s with actionable diagnostic and location",
			(_, workspaceDir, relativePath) => {
				expect(existsSync(join(repository, workspaceDir)), workspaceDir).toBe(
					true,
				);
				const json = lintFixture({
					workspaceDir,
					relativePath,
					source: unchecked,
					reporter: "json",
				});
				expect(json.status).toBe(1);
				expect(json.checked).toBe(1);
				expect(json.skipped).toBe(0);
				const [match] = pluginErrors(json.diagnostics);
				expect(match).toBeDefined();
				expect(match?.location?.path).toBe(json.target);
				expect(match?.location?.start).toEqual({ line: 1, column: 48 });

				const terminal = lintFixture({
					workspaceDir,
					relativePath,
					source: unchecked,
					reporter: "terminal",
				});
				expect(terminal.status).toBe(1);
				expect(terminal.output).toContain(`${terminal.target}:1:48`);
				expect(terminal.output).toMatch(/noTypeAssertion:/);
				expect(terminal.output).toMatch(/structural schema/);
				expect(terminal.output).toMatch(
					/biome-ignore lint\/plugin\/noTypeAssertion:/,
				);
			},
		);

		test.each([
			[
				"double cast through unknown",
				"export function cast(input: string) { return input as unknown as number; }\n",
			],
			[
				"as any assertion",
				"export function cast(input: unknown) { return input as any; }\n",
			],
			[
				"angle-bracket type assertion",
				"export function cast(input: unknown) { return <number>input; }\n",
			],
			[
				"assignment target assertion to unknown",
				"export function assign(target: { a: number }) { (target as unknown) = 1; }\n",
			],
			[
				"suppression without rationale",
				[
					"// biome-ignore lint/plugin/noTypeAssertion",
					"export function cast(input: unknown) { return input as number; }",
					"",
				].join("\n"),
			],
		] as const)("rejects %s in production code", (_, source) => {
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/capabilities/example/handler.ts",
				source,
			});
			expect(result.status).toBe(1);
			expect(result.checked).toBe(1);
			expect(pluginErrors(result.diagnostics)).toHaveLength(1);
		});

		test("accepts as const, widening to unknown, satisfies, type narrowing, and documented narrow suppression", () => {
			const source = [
				'export const modes = ["vibe", "proportions"] as const;',
				"export const settings = { retries: 3 } satisfies { retries: number };",
				"export function parseJson(text: string) {",
				"  const raw = JSON.parse(text) as unknown;",
				"  const wrapped = raw as (unknown);",
				'  return typeof wrapped === "string" ? wrapped : "";',
				"}",
				"export function bridged(value: unknown): number {",
				"  // biome-ignore lint/plugin/noTypeAssertion: third-party typing limitation requires cast",
				"  return value as number;",
				"}",
				"",
			].join("\n");
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/capabilities/example/handler.ts",
				source,
			});
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.skipped).toBe(0);
			expect(result.diagnostics).toStrictEqual([]);
		});

		test.each([
			["unit test file", "apps/asset", "test/example.test.ts"],
			["test helper file", "apps/asset", "test/helpers/fixture.ts"],
			["colocated spec file", "apps/asset", "src/example.spec.ts"],
			["frontend TSX test file", "apps/web", "src/example.test.tsx"],
			[
				"vendored crap-typescript-core source",
				"packages/crap-typescript-core",
				"src/example.ts",
			],
		] as const)(
			"allows type assertions in excluded linted scope: %s",
			(_, workspaceDir, relativePath) => {
				const result = lintFixture({
					workspaceDir,
					relativePath,
					source: unchecked,
				});
				expect(result.status).toBe(0);
				expect(result.checked).toBe(1);
				expect(result.skipped).toBe(0);
				expect(pluginErrors(result.diagnostics)).toStrictEqual([]);
			},
		);

		test("excludes vendored istanbul-lib-coverage source via documented workspace boundary", () => {
			const result = lintFixture({
				workspaceDir: "packages/istanbul-lib-coverage",
				relativePath: "src/example.ts",
				source: unchecked,
				allowUnmatched: true,
			});
			expect(result.status).toBe(0);
			expect(result.checked).toBe(0);
			expect(result.diagnostics).toStrictEqual([]);
		});
	},
);

describe(
	"backend Effect runtime execution boundary rule",
	serviceCompositionTests,
	() => {
		const runtimeErrors = (diagnostics: BiomeDiagnostic[]) =>
			diagnostics.filter(
				(diagnostic) =>
					diagnostic.category === "plugin" &&
					diagnostic.message.startsWith("noEffectRuntimeExecution:"),
			);
		const runPromise =
			"export function run(Effect: { runPromise: (x: unknown) => unknown }, eff: unknown) { return Effect.runPromise(eff); }\n";

		test.each([
			[
				"Effect.runPromise in backend capability",
				"apps/asset",
				"src/capabilities/example/handler.ts",
				runPromise,
				"Effect.runPromise",
				{ line: 1, column: 93 },
			],
			[
				"Effect.runSync in backend driven adapter",
				"apps/asset",
				"src/adapters/example/store.ts",
				"export function run(Effect: { runSync: (x: unknown) => unknown }, eff: unknown) { return Effect.runSync(eff); }\n",
				"Effect.runSync",
				{ line: 1, column: 90 },
			],
			[
				"Effect.runPromise in Factory capabilities package",
				"packages/factory-capabilities",
				"src/capabilities/job/example.ts",
				runPromise,
				"Effect.runPromise",
				{ line: 1, column: 93 },
			],
			[
				"Effect.runPromiseWith in Factory GitHub driven adapter package",
				"packages/factory-adapter-github",
				"src/example.ts",
				"export function run(Effect: { runPromiseWith: (ctx: unknown) => (x: unknown) => unknown }, ctx: unknown, eff: unknown) { return Effect.runPromiseWith(ctx)(eff); }\n",
				"Effect.runPromiseWith",
				{ line: 1, column: 129 },
			],
			[
				"Effect.runPromise in Factory platform shared adapter package",
				"packages/factory-platform",
				"src/example.ts",
				runPromise,
				"Effect.runPromise",
				{ line: 1, column: 93 },
			],
			[
				"Effect.runPromise value reference in Factory T3 driven adapter package",
				"packages/factory-adapter-t3",
				"src/example.ts",
				"export function choose(Effect: { runPromise: (x: unknown) => unknown }, custom?: (x: unknown) => unknown) { return custom ?? Effect.runPromise; }\n",
				"Effect.runPromise",
				{ line: 1, column: 126 },
			],
		] as const)(
			"rejects %s with actionable diagnostic and location",
			(_, workspaceDir, relativePath, source, expectedCall, start) => {
				const json = lintFixture({ workspaceDir, relativePath, source });
				expect(json.status).toBe(1);
				expect(json.checked).toBe(1);
				expect(json.skipped).toBe(0);
				const [match] = runtimeErrors(json.diagnostics);
				expect(match).toBeDefined();
				expect(match?.location?.path).toBe(json.target);
				expect(match?.location?.start).toEqual(start);

				const terminal = lintFixture({
					workspaceDir,
					relativePath,
					source,
					reporter: "terminal",
				});
				expect(terminal.status).toBe(1);
				expect(terminal.output).toContain(
					`${terminal.target}:${start.line}:${start.column}`,
				);
				expect(terminal.output).toContain(expectedCall);
				expect(terminal.output).toMatch(
					/driving adapters or composition roots/,
				);
			},
		);

		test.each([
			[
				"Effect.runFork",
				"export const run = (Effect: { runFork: (x: unknown) => unknown }, x: unknown) => Effect.runFork(x);\n",
			],
			[
				"Effect.runCallback",
				"export const run = (Effect: { runCallback: (x: unknown) => unknown }, x: unknown) => Effect.runCallback(x);\n",
			],
			[
				"Effect.runPromiseExit",
				"export const run = (Effect: { runPromiseExit: (x: unknown) => unknown }, x: unknown) => Effect.runPromiseExit(x);\n",
			],
			[
				"Effect.runSyncExit",
				"export const run = (Effect: { runSyncExit: (x: unknown) => unknown }, x: unknown) => Effect.runSyncExit(x);\n",
			],
			[
				"Effect.runSyncWith",
				"export const run = (Effect: { runSyncWith: (c: unknown) => (x: unknown) => unknown }, c: unknown, x: unknown) => Effect.runSyncWith(c)(x);\n",
			],
			[
				"Runtime.runPromise",
				"export const run = (Runtime: { runPromise: (r: unknown) => (x: unknown) => unknown }, r: unknown, x: unknown) => Runtime.runPromise(r)(x);\n",
			],
			[
				"computed Effect['runPromise']",
				"export const run = (Effect: { runPromise: (x: unknown) => unknown }, x: unknown) => Effect['runPromise'](x);\n",
			],
		] as const)("rejects sibling runner %s in capability code", (_, source) => {
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/capabilities/example/handler.ts",
				source,
			});
			expect(result.status).toBe(1);
			expect(runtimeErrors(result.diagnostics)).toHaveLength(1);
		});

		test("accepts Effect composition and scoped FiberSet helpers in capabilities and driven adapters", () => {
			const source = [
				"export function compose(Effect: { gen: (fn: () => unknown) => unknown }, FiberSet: { runtimePromise: (f: unknown) => () => unknown }, fibers: unknown) {",
				"  const run = FiberSet.runtimePromise(fibers);",
				"  return Effect.gen(() => run);",
				"}",
				"",
			].join("\n");
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/adapters/example/store.ts",
				source,
			});
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.diagnostics).toStrictEqual([]);
		});

		test.each([
			["HTTP driving adapter", "apps/gateway", "src/http/example.ts"],
			["GraphQL driving adapter", "apps/gateway", "src/graphql/example.ts"],
			[
				"composition root directory",
				"apps/factory",
				"src/composition/example.ts",
			],
			["bootstrap composition root", "apps/asset", "src/bootstrap.ts"],
			["factory executable entry point", "apps/factory", "src/main.ts"],
			["config loader", "apps/gateway", "src/config.ts"],
			[
				"Factory platform package tests",
				"packages/factory-platform",
				"test/example.test.ts",
			],
			[
				"Factory HTTP contract package",
				"packages/factory-http-contract",
				"src/example.ts",
			],
			[
				"Factory test fixtures package",
				"packages/factory-test-fixtures",
				"src/example.ts",
			],
			[
				"shared library package",
				"packages/connections",
				"src/adapters/example.ts",
			],
			[
				"frontend apps/web workspace",
				"apps/web",
				"src/capabilities/example.ts",
			],
			[
				"frontend apps/web-e2e workspace",
				"apps/web-e2e",
				"src/adapters/example.ts",
			],
			[
				"Factory frontend package",
				"packages/factory-frontend",
				"src/adapters/example.ts",
			],
			["repository script", "scripts", "adapters/example.ts"],
			["unit test file", "apps/asset", "test/example.test.ts"],
			[
				"Factory driven adapter package test fixture",
				"packages/factory-adapter-github",
				"test/fixtures/example.ts",
			],
			[
				"colocated adapter test file",
				"apps/gateway",
				"src/adapters/opensearch/example.test.ts",
			],
			[
				"colocated capability spec file",
				"apps/asset",
				"src/capabilities/example/handler.spec.ts",
			],
		] as const)(
			"allows Effect.runPromise in permitted scope: %s",
			(_, workspaceDir, relativePath) => {
				const result = lintFixture({
					workspaceDir,
					relativePath,
					source: runPromise,
				});
				expect(result.status).toBe(0);
				expect(result.checked).toBe(1);
				expect(runtimeErrors(result.diagnostics)).toStrictEqual([]);
			},
		);
	},
);

describe(
	"backend Effect.logError cause context boundary rule",
	serviceCompositionTests,
	() => {
		const causeErrors = (diagnostics: BiomeDiagnostic[]) =>
			diagnostics.filter(
				(diagnostic) =>
					diagnostic.category === "plugin" &&
					diagnostic.message.startsWith("requireEffectLogErrorCause:"),
			);
		const bareMessage =
			"export function log(Effect: { logError: (...a: unknown[]) => unknown }) { return Effect.logError('Provider unavailable'); }\n";

		test.each([
			[
				"bare string in driven adapter",
				"apps/asset",
				"src/adapters/authors/example.ts",
				bareMessage,
				{ line: 1, column: 82 },
			],
			[
				"object payload omitting cause in capability",
				"apps/asset",
				"src/capabilities/sources/example.ts",
				"export function log(Effect: { logError: (...a: unknown[]) => unknown }, op: string) { return Effect.logError('Failed', { operation: op }); }\n",
				{ line: 1, column: 94 },
			],
			[
				"piped annotateLogs omitting cause in composition root",
				"apps/gateway",
				"src/bootstrap.ts",
				"export function log(Effect: { logError: (...a: unknown[]) => { pipe: (...ops: unknown[]) => unknown }; annotateLogs: (x: unknown) => unknown }, op: string) { return Effect.logError('Startup failed').pipe(Effect.annotateLogs({ operation: op })); }\n",
				{ line: 1, column: 166 },
			],
			[
				"bare string in Factory store driven adapter package",
				"packages/factory-adapter-store",
				"src/example.ts",
				bareMessage,
				{ line: 1, column: 82 },
			],
			[
				"bare string in Factory platform package",
				"packages/factory-platform",
				"src/example.ts",
				bareMessage,
				{ line: 1, column: 82 },
			],
		] as const)(
			"rejects %s with actionable diagnostic and location",
			(_, workspaceDir, relativePath, source, start) => {
				const json = lintFixture({ workspaceDir, relativePath, source });
				expect(json.status).toBe(1);
				expect(json.checked).toBe(1);
				expect(json.skipped).toBe(0);
				const [match] = causeErrors(json.diagnostics);
				expect(match).toBeDefined();
				expect(match?.location?.path).toBe(json.target);
				expect(match?.location?.start).toEqual(start);

				const terminal = lintFixture({
					workspaceDir,
					relativePath,
					source,
					reporter: "terminal",
				});
				expect(terminal.status).toBe(1);
				expect(terminal.output).toContain(
					`${terminal.target}:${start.line}:${start.column}`,
				);
				expect(terminal.output).toMatch(/requireEffectLogErrorCause:/);
				expect(terminal.output).toMatch(/structured failure cause context/);
			},
		);

		test.each([
			[
				"zero arguments",
				"export function log(Effect: { logError: () => unknown }) { return Effect.logError(); }\n",
			],
			[
				"template literal message only",
				`export function log(Effect: { logError: (m: string) => unknown }, id: string) { return Effect.logError(\`Failed for \${id}\`); }\n`,
			],
			[
				"string concatenation message",
				"export function log(Effect: { logError: (m: string) => unknown }, reason: string) { return Effect.logError('Failed: ' + reason); }\n",
			],
			[
				"null cause field",
				"export function log(Effect: { logError: (...a: unknown[]) => unknown }) { return Effect.logError('Failed', { cause: null }); }\n",
			],
			[
				"undefined cause field",
				"export function log(Effect: { logError: (...a: unknown[]) => unknown }) { return Effect.logError('Failed', { cause: undefined }); }\n",
			],
			[
				"empty string cause field",
				"export function log(Effect: { logError: (...a: unknown[]) => unknown }) { return Effect.logError('Failed', { cause: '' }); }\n",
			],
		] as const)("rejects %s in backend code", (_, source) => {
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/adapters/example/store.ts",
				source,
			});
			expect(result.status).toBe(1);
			expect(causeErrors(result.diagnostics)).toHaveLength(1);
		});

		test("accepts Effect.logError with direct cause, structured payload, point-free reference, and annotateLogs cause", () => {
			const source = [
				"interface EffectLike {",
				"  logError: (...args: unknown[]) => { pipe: (...ops: unknown[]) => unknown };",
				"  logWarning: (msg: string) => unknown;",
				"  annotateLogs: (...args: unknown[]) => unknown;",
				"  tapError: (fn: unknown) => unknown;",
				"}",
				"export function validLogs(Effect: EffectLike, pipe: (...args: unknown[]) => unknown, cause: unknown, error: { cause: unknown }) {",
				"  Effect.logError(error);",
				"  Effect.logError('Delivery failed', cause);",
				"  Effect.logError('Persistence failed', { operation: 'save', cause: error.cause });",
				"  Effect.logError('Resize failed', { diagnostic: error.cause });",
				"  Effect.logError('Gateway failed').pipe(Effect.annotateLogs({ failures: [cause] }));",
				"  Effect.logError('Gateway failed').pipe(Effect.annotateLogs('cause', cause));",
				"  pipe(Effect.logError('Gateway failed'), Effect.annotateLogs({ cause }));",
				"  Effect.annotateLogs(Effect.logError('Gateway failed'), { cause });",
				"  Effect.tapError(Effect.logError);",
				"  Effect.logWarning('Non-error warning without cause');",
				"}",
				"",
			].join("\n");
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/adapters/example/store.ts",
				source,
			});
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.diagnostics).toStrictEqual([]);
		});

		test.each([
			["frontend apps/web workspace", "apps/web", "src/lib/logger.ts"],
			[
				"frontend apps/web-e2e workspace",
				"apps/web-e2e",
				"src/verify-environment.ts",
			],
			["Factory frontend package", "packages/factory-frontend", "src/App.tsx"],
			[
				"Factory HTTP contract package",
				"packages/factory-http-contract",
				"src/example.ts",
			],
			[
				"Factory test fixtures package",
				"packages/factory-test-fixtures",
				"src/example.ts",
			],
			["shared library package", "packages/connections", "src/example.ts"],
			["repository script", "scripts", "example.ts"],
			["unit test file", "apps/asset", "test/example.test.ts"],
			[
				"colocated spec file",
				"apps/asset",
				"src/capabilities/example/handler.spec.ts",
			],
		] as const)(
			"does not enforce requireEffectLogErrorCause outside backend scope: %s",
			(_, workspaceDir, relativePath) => {
				const result = lintFixture({
					workspaceDir,
					relativePath,
					source: bareMessage,
				});
				expect(result.status).toBe(0);
				expect(result.checked).toBe(1);
				expect(causeErrors(result.diagnostics)).toStrictEqual([]);
			},
		);
	},
);

describe(
	"backend tagged-error boundary rule (noPlainError)",
	serviceCompositionTests,
	() => {
		const plainErrors = (diagnostics: BiomeDiagnostic[]) =>
			diagnostics.filter(
				(diagnostic) =>
					diagnostic.category === "plugin" &&
					diagnostic.message.startsWith("noPlainError:"),
			);
		const throwPlain = "export function fail() { throw new Error('boom'); }\n";

		test.each([
			[
				"throw new Error in backend capability",
				"apps/asset",
				"src/capabilities/sources/example.ts",
				throwPlain,
				{ line: 1, column: 32 },
			],
			[
				"new Error as cause in backend adapter",
				"apps/gateway",
				"src/adapters/opensearch/example.ts",
				"export function wrap() { return { cause: new Error('bad response') }; }\n",
				{ line: 1, column: 42 },
			],
			[
				"Error() call without new in backend capability",
				"apps/asset",
				"src/capabilities/profile/example.ts",
				"export function fail() { return Error('boom'); }\n",
				{ line: 1, column: 33 },
			],
			[
				"new globalThis.Error in backend adapter",
				"apps/factory",
				"src/adapters/example.ts",
				"export function fail() { throw new globalThis.Error('boom'); }\n",
				{ line: 1, column: 32 },
			],
			[
				"throw new Error in Factory capabilities package",
				"packages/factory-capabilities",
				"src/capabilities/job/example.ts",
				throwPlain,
				{ line: 1, column: 32 },
			],
			[
				"throw new Error in Factory GitHub driven adapter package",
				"packages/factory-adapter-github",
				"src/example.ts",
				throwPlain,
				{ line: 1, column: 32 },
			],
			[
				"throw new Error in Factory store driven adapter package",
				"packages/factory-adapter-store",
				"src/example.ts",
				throwPlain,
				{ line: 1, column: 32 },
			],
			[
				"throw new Error in Factory git driven adapter package",
				"packages/factory-adapter-git",
				"src/example.ts",
				throwPlain,
				{ line: 1, column: 32 },
			],
			[
				"throw new Error in Factory T3 driven adapter package",
				"packages/factory-adapter-t3",
				"src/example.ts",
				throwPlain,
				{ line: 1, column: 32 },
			],
			[
				"throw new Error in Factory platform shared adapter package",
				"packages/factory-platform",
				"src/example.ts",
				throwPlain,
				{ line: 1, column: 32 },
			],
		] as const)(
			"rejects %s with actionable diagnostic and location",
			(_, workspaceDir, relativePath, source, start) => {
				const json = lintFixture({ workspaceDir, relativePath, source });
				expect(json.status).toBe(1);
				expect(json.checked).toBe(1);
				expect(json.skipped).toBe(0);
				const [match] = plainErrors(json.diagnostics);
				expect(match).toBeDefined();
				expect(match?.location?.path).toBe(json.target);
				expect(match?.location?.start).toEqual(start);

				const terminal = lintFixture({
					workspaceDir,
					relativePath,
					source,
					reporter: "terminal",
				});
				expect(terminal.status).toBe(1);
				expect(terminal.output).toContain(
					`${terminal.target}:${start.line}:${start.column}`,
				);
				expect(terminal.output).toMatch(/noPlainError:/);
				expect(terminal.output).toMatch(/application-owned tagged errors/);
				expect(terminal.output).toMatch(
					/biome-ignore lint\/plugin\/noPlainError:/,
				);
			},
		);

		test.each([
			[
				"globalThis['Error']() call",
				"export function fail() { return globalThis['Error']('boom'); }\n",
			],
			[
				"parenthesized new (Error)",
				"export function fail() { return new (Error)('boom'); }\n",
			],
			[
				"suppression without rationale",
				[
					"// biome-ignore lint/plugin/noPlainError",
					"export function fail() { throw new Error('boom'); }",
					"",
				].join("\n"),
			],
		] as const)("rejects %s in backend adapter code", (_, source) => {
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/adapters/example/store.ts",
				source,
			});
			expect(result.status).toBe(1);
			expect(plainErrors(result.diagnostics)).toHaveLength(1);
		});

		test.each([
			[
				"Data.TaggedError failure",
				[
					"import { Data } from 'effect';",
					"class DomainFailure extends Data.TaggedError('DomainFailure')<{ readonly message: string }> {}",
					"export function fail() { throw new DomainFailure({ message: 'failed' }); }",
					"",
				].join("\n"),
			],
			[
				"Effect.fail with a tagged error",
				[
					"class DomainFailure extends Error { readonly _tag = 'DomainFailure'; }",
					"export function fail(Effect: { fail: (e: unknown) => unknown }) { return Effect.fail(new DomainFailure('failed')); }",
					"",
				].join("\n"),
			],
			[
				"instanceof Error classification",
				"export function isError(cause: unknown) { return cause instanceof Error; }\n",
			],
			[
				"documented narrow suppression",
				[
					"export function workerInterop() {",
					"  // biome-ignore lint/plugin/noPlainError: Node stream or worker IPC contract requires a plain Error",
					"  return new Error('interop');",
					"}",
					"",
				].join("\n"),
			],
		] as const)("accepts %s in backend capability code", (_, source) => {
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/capabilities/example/handler.ts",
				source,
			});
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.skipped).toBe(0);
			expect(result.diagnostics).toStrictEqual([]);
		});

		test.each([
			["HTTP driving adapter", "apps/asset", "src/http/example.ts"],
			["GraphQL driving adapter", "apps/gateway", "src/graphql/example.ts"],
			[
				"composition root directory",
				"apps/factory",
				"src/composition/example.ts",
			],
			["factory executable entry point", "apps/factory", "src/main.ts"],
			["config loader", "apps/gateway", "src/config.ts"],
			[
				"Factory platform package tests",
				"packages/factory-platform",
				"test/example.test.ts",
			],
			[
				"Factory HTTP contract package",
				"packages/factory-http-contract",
				"src/example.ts",
			],
			[
				"Factory test fixtures package",
				"packages/factory-test-fixtures",
				"src/example.ts",
			],
			[
				"shared library package",
				"packages/connections",
				"src/adapters/example.ts",
			],
			[
				"frontend apps/web workspace",
				"apps/web",
				"src/capabilities/example.ts",
			],
			[
				"frontend apps/web-e2e workspace",
				"apps/web-e2e",
				"src/adapters/example.ts",
			],
			[
				"Factory frontend package",
				"packages/factory-frontend",
				"src/adapters/example.ts",
			],
			["repository script", "scripts", "adapters/example.ts"],
			["app script", "apps/asset", "scripts/adapters/example.ts"],
			["unit test file", "apps/asset", "test/example.test.ts"],
			[
				"Factory driven adapter package test fixture",
				"packages/factory-adapter-t3",
				"test/fixtures/example.ts",
			],
			[
				"colocated adapter test file",
				"apps/gateway",
				"src/adapters/opensearch/example.test.ts",
			],
			[
				"colocated capability spec file",
				"apps/asset",
				"src/capabilities/example/handler.spec.ts",
			],
		] as const)(
			"does not enforce noPlainError outside backend capability/adapter scope: %s",
			(_, workspaceDir, relativePath) => {
				const result = lintFixture({
					workspaceDir,
					relativePath,
					source:
						"export function fail() { throw new Error('allowed outside scope'); }\n",
				});
				expect(result.status).toBe(0);
				expect(result.checked).toBe(1);
				expect(plainErrors(result.diagnostics)).toStrictEqual([]);
			},
		);
	},
);

describe(
	"HTTP about:blank Problem Details boundary rule (noAboutBlankProblemType)",
	serviceCompositionTests,
	() => {
		const aboutBlank = (diagnostics: BiomeDiagnostic[]) =>
			diagnostics.filter(
				(diagnostic) =>
					diagnostic.category === "plugin" &&
					diagnostic.message.startsWith("noAboutBlankProblemType:"),
			);

		test.each([
			[
				"string literal in backend HTTP error response",
				"apps/asset",
				"src/http/problem.ts",
				'export const err = { type: "about:blank", status: 500, title: "Internal Error" };\n',
				{ line: 1, column: 28 },
			],
			[
				"single-quoted literal in gateway HTTP adapter",
				"apps/gateway",
				"src/http/index.ts",
				"export const err = { type: 'about:blank', status: 503 };\n",
				{ line: 1, column: 28 },
			],
			[
				"static template literal in Factory HTTP contract package",
				"packages/factory-http-contract",
				"src/problem.ts",
				"export const err = { type: `about:blank`, status: 400 };\n",
				{ line: 1, column: 28 },
			],
			[
				"string literal in Factory platform package",
				"packages/factory-platform",
				"src/http/problem.ts",
				'export const err = { type: "about:blank", status: 409 };\n',
				{ line: 1, column: 28 },
			],
			[
				"string literal in Factory GitHub driven adapter package",
				"packages/factory-adapter-github",
				"src/problem.ts",
				'export const err = { type: "about:blank", status: 502 };\n',
				{ line: 1, column: 28 },
			],
			[
				"uppercase ABOUT:BLANK in shared OpenAPI schema package",
				"packages/openapi",
				"src/schemas/example.ts",
				'export const fallbackType = "ABOUT:BLANK";\n',
				{ line: 1, column: 29 },
			],
			[
				"string literal type in shared auth package",
				"packages/auth",
				"src/example.ts",
				'export type FallbackProblemType = "about:blank";\n',
				{ line: 1, column: 35 },
			],
		] as const)(
			"rejects %s with actionable diagnostic and location",
			(_, workspaceDir, relativePath, source, start) => {
				const json = lintFixture({ workspaceDir, relativePath, source });
				expect(json.status).toBe(1);
				expect(json.checked).toBe(1);
				expect(json.skipped).toBe(0);
				const [match] = aboutBlank(json.diagnostics);
				expect(match).toBeDefined();
				expect(match?.location?.path).toBe(json.target);
				expect(match?.location?.start).toEqual(start);

				const terminal = lintFixture({
					workspaceDir,
					relativePath,
					source,
					reporter: "terminal",
				});
				expect(terminal.status).toBe(1);
				expect(terminal.output).toContain(
					`${terminal.target}:${start.line}:${start.column}`,
				);
				expect(terminal.output).toMatch(/noAboutBlankProblemType:/);
				expect(terminal.output).toMatch(/explicit, stable problem-type URI/);
			},
		);

		test("rejects suppression without rationale", () => {
			const source = [
				"// biome-ignore lint/plugin/noAboutBlankProblemType",
				'export const fallback = "about:blank";',
				"",
			].join("\n");
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/http/problem.ts",
				source,
			});
			expect(result.status).toBe(1);
			expect(aboutBlank(result.diagnostics)).toHaveLength(1);
		});

		test("accepts explicit problem-type URIs, JSDoc comments mentioning about:blank, and documented narrow suppression", () => {
			const source = [
				"/** RFC 9457 forbids defaulting to about:blank in WallpaperDB HTTP APIs. */",
				"export function problem(name: string, status: number) {",
				"  return {",
				`    type: \`https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/\${name}.md\`,`,
				"    status,",
				'    detail: "Problem Details responses must not use about:blank.",',
				"  };",
				"}",
				"export function nonProblemBlankUrl() {",
				"  // biome-ignore lint/plugin/noAboutBlankProblemType: explicit non-Problem-Details URL exception",
				'  return "about:blank";',
				"}",
				"",
			].join("\n");
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "src/http/problem.ts",
				source,
			});
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.skipped).toBe(0);
			expect(result.diagnostics).toStrictEqual([]);
		});

		test.each([
			[
				"frontend apps/web browser code",
				"apps/web",
				"src/components/preview.tsx",
			],
			[
				"frontend apps/web-e2e source",
				"apps/web-e2e",
				"src/verify-environment.ts",
			],
			["Factory frontend package", "packages/factory-frontend", "src/App.tsx"],
			[
				"Factory test fixtures package",
				"packages/factory-test-fixtures",
				"src/protocol.ts",
			],
			["unit test file", "apps/asset", "test/http.test.ts"],
			[
				"Factory driven adapter package test fixture",
				"packages/factory-adapter-t3",
				"test/fixtures/example.ts",
			],
			["colocated spec file", "apps/asset", "src/http/problem.spec.ts"],
			[
				"vendored crap-typescript-core source",
				"packages/crap-typescript-core",
				"src/example.ts",
			],
		] as const)(
			"does not enforce noAboutBlankProblemType in excluded scope: %s",
			(_, workspaceDir, relativePath) => {
				const result = lintFixture({
					workspaceDir,
					relativePath,
					source: 'export const blank = "about:blank";\n',
				});
				expect(result.status).toBe(0);
				expect(result.checked).toBe(1);
				expect(aboutBlank(result.diagnostics)).toStrictEqual([]);
			},
		);
	},
);

describe("Biome test-file coverage", serviceCompositionTests, () => {
	// Broader than any single rule's test classification on purpose: every
	// file a test-hygiene rule checks, including test-fixture package sources.
	const testFilePattern =
		/(?:^|\/)(?:test|tests|specs|__tests__)\/.*\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$|^packages\/[^/]*test-fixtures\/src\/.*\.[cm]?[jt]sx?$/;

	test("excludes no tracked test file through a biome.json negation except the documented vendored and fixture files", () => {
		const tracked = execFileSync("git", ["ls-files"], {
			cwd: repository,
			encoding: "utf8",
		})
			.split("\n")
			.filter(Boolean);
		const testFiles = tracked.filter((file) => testFilePattern.test(file));
		const excluded = new Set<string>();
		for (const config of tracked.filter(
			(file) => file === "biome.json" || file.endsWith("/biome.json"),
		)) {
			const directory = dirname(config);
			const prefix = directory === "." ? "" : `${directory}/`;
			const parsed: { files?: { includes?: string[] } } = JSON.parse(
				readFileSync(join(repository, config), "utf8"),
			);
			const negations = (parsed.files?.includes ?? [])
				.filter((pattern) => pattern.startsWith("!"))
				.map((pattern) => pattern.replace(/^!+/, ""));
			for (const file of testFiles) {
				if (!file.startsWith(prefix)) continue;
				const relative = file.slice(prefix.length);
				if (
					negations.some(
						(pattern) =>
							matchesGlob(relative, pattern) ||
							matchesGlob(relative, `${pattern}/**`),
					)
				) {
					excluded.add(file);
				}
			}
		}

		expect([...excluded].sort()).toStrictEqual([
			"packages/istanbul-lib-coverage/test/coverage-map.test.ts",
			"packages/istanbul-lib-coverage/test/file.test.ts",
			"packages/istanbul-lib-coverage/test/foreign-instance.test.ts",
			"packages/istanbul-lib-coverage/test/index.test.ts",
			"packages/istanbul-lib-coverage/test/percent.test.ts",
			"test/fixtures/crap/callbacks.test.ts",
			"test/fixtures/crap/callbacks.ts",
		]);
	});
});

describe(
	"test setTimeout sleep boundary rule (noTestSetTimeout)",
	serviceCompositionTests,
	() => {
		const testSleeps = (diagnostics: BiomeDiagnostic[]) =>
			diagnostics.filter(
				(diagnostic) =>
					diagnostic.category === "plugin" &&
					diagnostic.message.startsWith("noTestSetTimeout:"),
			);
		const rawSleep =
			"export async function pause() { await new Promise((resolve) => setTimeout(resolve, 50)); }\n";

		test.each([
			[
				"raw setTimeout sleep in backend app unit test",
				"apps/asset",
				"test/example.test.ts",
				rawSleep,
				{ line: 1, column: 64 },
			],
			[
				"globalThis.setTimeout in test helper",
				"apps/asset",
				"test/helpers/fixture.ts",
				"export function later(fn: () => void) { return globalThis.setTimeout(fn, 20); }\n",
				{ line: 1, column: 48 },
			],
			[
				"window.setTimeout in colocated frontend spec",
				"apps/web",
				"src/example.spec.tsx",
				"export function later(fn: () => void) { return window.setTimeout(fn, 20); }\n",
				{ line: 1, column: 48 },
			],
			[
				"aliased node:timers/promises setTimeout in E2E spec",
				"apps/web-e2e",
				"specs/example.spec.ts",
				'import { setTimeout as delay } from "node:timers/promises";\nexport async function pause() { await delay(50); }\n',
				{ line: 2, column: 39 },
			],
			[
				"raw sleep in Factory test fixtures package source",
				"packages/factory-test-fixtures",
				"src/protocol.ts",
				rawSleep,
				{ line: 1, column: 64 },
			],
			[
				"raw sleep in Factory driven adapter package test",
				"packages/factory-adapter-t3",
				"test/example.test.ts",
				rawSleep,
				{ line: 1, column: 64 },
			],
			[
				"raw sleep in Factory platform package test",
				"packages/factory-platform",
				"test/example.test.ts",
				rawSleep,
				{ line: 1, column: 64 },
			],
			[
				"raw sleep in shared config package test",
				"packages/config",
				"test/example.test.ts",
				rawSleep,
				{ line: 1, column: 64 },
			],
			[
				"raw sleep in shared telemetry package test",
				"packages/telemetry",
				"test/example.test.ts",
				rawSleep,
				{ line: 1, column: 64 },
			],
			[
				"raw sleep in shared Vitest config package test",
				"packages/vitest-config",
				"test/example.test.ts",
				rawSleep,
				{ line: 1, column: 64 },
			],
			[
				"raw sleep in repository script test",
				"scripts",
				"example.test.ts",
				rawSleep,
				{ line: 1, column: 64 },
			],
			...(
				[
					["apps/web", "test"],
					["apps/variant-generator", "test"],
					["packages/crap-typescript-core", "test"],
					["packages/test-utils", "tests"],
					["packages/testcontainers", "test"],
					["packages/url-ipv4-resolver", "test"],
				] as const
			).map(
				([workspaceDir, testDirectory]) =>
					[
						`raw sleep in ${workspaceDir} ${testDirectory} directory despite files.includes without tests`,
						workspaceDir,
						`${testDirectory}/example.test.ts`,
						rawSleep,
						{ line: 1, column: 64 },
					] as const,
			),
		] as const)(
			"rejects %s with actionable diagnostic and location",
			(_, workspaceDir, relativePath, source, start) => {
				const json = lintFixture({ workspaceDir, relativePath, source });
				expect(json.status).toBe(1);
				expect(json.checked).toBe(1);
				expect(json.skipped).toBe(0);
				const [match] = testSleeps(json.diagnostics);
				expect(match).toBeDefined();
				expect(match?.location?.path).toBe(json.target);
				expect(match?.location?.start).toEqual(start);

				const terminal = lintFixture({
					workspaceDir,
					relativePath,
					source,
					reporter: "terminal",
				});
				expect(terminal.status).toBe(1);
				expect(terminal.output).toContain(
					`${terminal.target}:${start.line}:${start.column}`,
				);
				expect(terminal.output).toMatch(/noTestSetTimeout:/);
				expect(terminal.output).toMatch(/observable condition/);
				expect(terminal.output).toMatch(
					/biome-ignore lint\/plugin\/noTestSetTimeout:/,
				);
			},
		);

		test.each([
			[
				"default import promiseTimers.setTimeout",
				'import timers from "node:timers/promises";\nexport async function pause() { await timers.setTimeout(25); }\n',
			],
			[
				"namespace import timers.setTimeout",
				'import * as timers from "timers/promises";\nexport async function pause() { await timers.setTimeout(25); }\n',
			],
			[
				"destructured dynamic import setTimeout",
				'export async function pause() { const { setTimeout: delay } = await import("node:timers/promises"); await delay(25); }\n',
			],
			[
				"aliased globalThis.setTimeout variable",
				"const nativeTimeout = globalThis.setTimeout;\nexport function later(fn: () => void) { return nativeTimeout(fn, 20); }\n",
			],
			[
				"suppression without rationale",
				[
					"// biome-ignore lint/plugin/noTestSetTimeout",
					"export function later(fn: () => void) { return setTimeout(fn, 20); }",
					"",
				].join("\n"),
			],
		] as const)("rejects %s in test code", (_, source) => {
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "test/example.test.ts",
				source,
			});
			expect(result.status).toBe(1);
			expect(testSleeps(result.diagnostics)).toHaveLength(1);
		});

		test("accepts observable waits, socket/test/fake setTimeout methods, fake-timer config, spyOn, setImmediate, and documented suppression", () => {
			const source = [
				'import { setImmediate } from "node:timers/promises";',
				'import promiseTimers from "node:timers/promises";',
				"export async function validTest(",
				"  vi: { waitFor: (fn: () => void) => Promise<void>; useFakeTimers: (o: object) => void; spyOn: (o: object, m: string) => void },",
				"  socket: { setTimeout: (ms: number, fn: () => void) => void },",
				"  test: { setTimeout: (ms: number) => void },",
				"  fake: { setTimeout: (fn: () => void, ms: number) => void },",
				") {",
				"  test.setTimeout(60000);",
				'  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });',
				'  vi.spyOn(promiseTimers, "setTimeout");',
				"  socket.setTimeout(1000, () => {});",
				"  fake.setTimeout(() => {}, 50);",
				"  await vi.waitFor(() => {});",
				"  await setImmediate();",
				"  // biome-ignore lint/plugin/noTestSetTimeout: directly exercises timeout deadline mechanics",
				"  return setTimeout(() => {}, 100);",
				"}",
				"",
			].join("\n");
			const result = lintFixture({
				workspaceDir: "apps/asset",
				relativePath: "test/example.test.ts",
				source,
			});
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.skipped).toBe(0);
			expect(result.diagnostics).toStrictEqual([]);
		});

		test.each([
			[
				"backend capability source",
				"apps/asset",
				"src/capabilities/example/handler.ts",
			],
			[
				"shared connections timer implementation",
				"packages/connections",
				"src/timer/example.ts",
			],
			[
				"Factory platform package source",
				"packages/factory-platform",
				"src/example.ts",
			],
			[
				"Factory driven adapter package source",
				"packages/factory-adapter-t3",
				"src/example.ts",
			],
			["frontend component debounce", "apps/web", "src/components/example.tsx"],
			["repository script", "scripts", "example.ts"],
		] as const)(
			"does not enforce noTestSetTimeout in non-test production code: %s",
			(_, workspaceDir, relativePath) => {
				const result = lintFixture({
					workspaceDir,
					relativePath,
					source:
						"export function schedule(fn: () => void) { return setTimeout(fn, 50); }\n",
				});
				expect(result.status).toBe(0);
				expect(result.checked).toBe(1);
				expect(testSleeps(result.diagnostics)).toStrictEqual([]);
			},
		);
	},
);
