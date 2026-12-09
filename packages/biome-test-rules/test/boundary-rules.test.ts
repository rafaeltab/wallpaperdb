import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { functionalDetailTests } from "./helpers/tags.ts";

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

const require = createRequire(import.meta.url);
const repository = fileURLToPath(new URL("../../../", import.meta.url));
const biome = join(
	dirname(require.resolve("@biomejs/biome/package.json")),
	"bin/biome",
);

const workspaceConfigs = [
	"apps/asset/biome.json",
	"apps/factory/biome.json",
	"apps/ingestor/biome.json",
	"apps/web/biome.json",
	"apps/web-e2e/biome.json",
	"packages/core/biome.json",
	"packages/crap-typescript-core/biome.json",
	"packages/istanbul-lib-coverage/biome.json",
	"packages/react-muuri/biome.json",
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
	workspaceDir: string,
	filePath: string,
	source: string,
	reporter?: "json",
	allowUnmatched?: boolean,
): BiomeJsonResult;
function lintFixture(
	workspaceDir: string,
	filePath: string,
	source: string,
	reporter: "terminal",
	allowUnmatched?: boolean,
): BiomeTerminalResult;
function lintFixture(
	workspaceDir: string,
	filePath: string,
	source: string,
	reporter: "json" | "terminal" = "json",
	allowUnmatched = false,
): BiomeJsonResult | BiomeTerminalResult {
	const directory = createFixtureWorkspace();
	try {
		const absoluteFile = join(directory, filePath);
		mkdirSync(dirname(absoluteFile), { recursive: true });
		writeFileSync(absoluteFile, source);
		const cwd = join(directory, workspaceDir);
		const target = relative(cwd, absoluteFile);
		const result = spawnSync(
			process.execPath,
			[
				biome,
				"lint",
				...(allowUnmatched ? ["--no-errors-on-unmatched"] : []),
				...(reporter === "json" ? ["--reporter=json"] : []),
				target,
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
				target,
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
			target,
			checked: report.summary.changed + report.summary.unchanged,
			skipped: report.summary.skipped,
			diagnostics: report.diagnostics,
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

describe("non-null assertion boundary rule", functionalDetailTests, () => {
	test.each([
		[
			"backend capability source",
			"apps/asset",
			"apps/asset/src/capabilities/example/handler.ts",
		],
		[
			"react-muuri source",
			"packages/react-muuri",
			"packages/react-muuri/src/example.ts",
		],
		[
			"composition root",
			"apps/factory",
			"apps/factory/src/composition/example.ts",
		],
		[
			"factory v2 demo entry point",
			"apps/factory",
			"apps/factory/src/http/v2/demo.ts",
		],
		[
			"web-e2e verify entry point",
			"apps/web-e2e",
			"apps/web-e2e/src/verify-environment.ts",
		],
		["repository script", "scripts", "scripts/example.ts"],
	] as const)(
		"rejects non-null assertion in %s with actionable diagnostic and location",
		(_, workspaceDir, filePath) => {
			const source =
				"export function size(value?: string) { return value!.length; }\n";
			const json = lintFixture(workspaceDir, filePath, source, "json");
			expect(json.status).toBe(1);
			expect(json.checked).toBe(1);
			expect(json.skipped).toBe(0);
			const match = json.diagnostics.find(
				(diagnostic) => diagnostic.category === "lint/style/noNonNullAssertion",
			);
			expect(match).toBeDefined();
			expect(match?.location?.path).toBe(json.target);
			expect(match?.location?.start).toEqual({ line: 1, column: 47 });

			const terminal = lintFixture(workspaceDir, filePath, source, "terminal");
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
		const result = lintFixture(
			"apps/asset",
			"apps/asset/src/capabilities/example/handler.ts",
			source,
		);
		expect(result.status).toBe(0);
		expect(result.checked).toBe(1);
		expect(result.skipped).toBe(0);
		expect(result.diagnostics).toStrictEqual([]);
	});

	test.each([
		["unit test file", "apps/asset", "apps/asset/test/example.test.ts"],
		["test helper file", "apps/asset", "apps/asset/test/helpers/fixture.ts"],
		["colocated spec file", "apps/asset", "apps/asset/src/example.spec.ts"],
	] as const)(
		"allows non-null assertion in linted %s",
		(_, workspaceDir, filePath) => {
			const source =
				"export function size(value?: string) { return value!.length; }\n";
			const result = lintFixture(workspaceDir, filePath, source);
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
		const result = lintFixture(
			"packages/istanbul-lib-coverage",
			"packages/istanbul-lib-coverage/src/example.ts",
			source,
			"json",
			true,
		);
		expect(result.status).toBe(0);
		expect(result.checked).toBe(0);
		expect(result.diagnostics).toStrictEqual([]);
	});
});

describe("process.env placement boundary rule", functionalDetailTests, () => {
	test.each([
		[
			"backend capability source",
			"apps/asset",
			"apps/asset/src/capabilities/example/handler.ts",
		],
		[
			"driven adapter source",
			"apps/factory",
			"apps/factory/src/adapters/github/example.ts",
		],
		[
			"shared connection source",
			"packages/core",
			"packages/core/src/connections/example.ts",
		],
		["frontend TSX entry point", "apps/web", "apps/web/src/main.tsx"],
		[
			"nested src/scripts source",
			"apps/asset",
			"apps/asset/src/scripts/sneaky.ts",
		],
		[
			"capability *.config.ts file",
			"apps/asset",
			"apps/asset/src/capabilities/example/policy.config.ts",
		],
		[
			"non-CLI coverage-tools module",
			"packages/coverage-tools",
			"packages/coverage-tools/src/other.mts",
		],
	] as const)(
		"rejects process.env read in %s with actionable diagnostic and location",
		(_, workspaceDir, filePath) => {
			const source =
				"export function readKey() { return process.env.API_KEY; }\n";
			const json = lintFixture(workspaceDir, filePath, source, "json");
			expect(json.status).toBe(1);
			expect(json.checked).toBe(1);
			expect(json.skipped).toBe(0);
			const match = json.diagnostics.find(
				(diagnostic) => diagnostic.category === "lint/style/noProcessEnv",
			);
			expect(match).toBeDefined();
			expect(match?.location?.path).toBe(json.target);
			expect(match?.location?.start).toEqual({ line: 1, column: 36 });

			const terminal = lintFixture(workspaceDir, filePath, source, "terminal");
			expect(terminal.status).toBe(1);
			expect(terminal.output).toContain(`${terminal.target}:1:36`);
			expect(terminal.output).toMatch(/Don't use process\.env/);
			expect(terminal.output).toMatch(/centralized configuration/);
		},
	);

	test("accepts typed configuration passed inward in production code", () => {
		const source =
			"export function readKey(config: { apiKey: string }) { return config.apiKey; }\n";
		const result = lintFixture(
			"apps/asset",
			"apps/asset/src/capabilities/example/handler.ts",
			source,
		);
		expect(result.status).toBe(0);
		expect(result.checked).toBe(1);
		expect(result.skipped).toBe(0);
		expect(result.diagnostics).toStrictEqual([]);
	});

	test.each([
		["app config loader", "apps/asset", "apps/asset/src/config.ts"],
		[
			"core config env parser",
			"packages/core",
			"packages/core/src/config/utils/env-parser.ts",
		],
		[
			"composition root directory",
			"apps/factory",
			"apps/factory/src/composition/example.ts",
		],
		["bootstrap composition root", "apps/asset", "apps/asset/src/bootstrap.ts"],
		[
			"backend executable entry point",
			"apps/asset",
			"apps/asset/src/index.mts",
		],
		[
			"factory executable entry point",
			"apps/factory",
			"apps/factory/src/main.ts",
		],
		[
			"factory v2 demo entry point",
			"apps/factory",
			"apps/factory/src/http/v2/demo.ts",
		],
		[
			"web-e2e verify entry point",
			"apps/web-e2e",
			"apps/web-e2e/src/verify-environment.ts",
		],
		[
			"coverage-tools CLI entry point",
			"packages/coverage-tools",
			"packages/coverage-tools/src/crap.mts",
		],
		["root scripts workspace", "scripts", "scripts/example.ts"],
		["app scripts directory", "apps/asset", "apps/asset/scripts/example.ts"],
		[
			"factory frontend scripts directory",
			"apps/factory",
			"apps/factory/frontend/scripts/example.ts",
		],
		["drizzle config", "apps/asset", "apps/asset/drizzle.config.ts"],
		["esbuild config", "apps/asset", "apps/asset/esbuild.config.ts"],
		["vite config", "apps/web", "apps/web/vite.config.ts"],
		["playwright config", "apps/web-e2e", "apps/web-e2e/playwright.config.ts"],
		[
			"vitest-config package",
			"packages/vitest-config",
			"packages/vitest-config/src/index.ts",
		],
		[
			"test-logger package",
			"packages/test-logger",
			"packages/test-logger/src/index.ts",
		],
		["test file", "apps/asset", "apps/asset/test/example.test.ts"],
		["test fixture helper", "apps/asset", "apps/asset/test/fixtures/helper.ts"],
		["colocated spec file", "apps/asset", "apps/asset/src/example.spec.ts"],
		[
			"vendored crap-typescript-core source",
			"packages/crap-typescript-core",
			"packages/crap-typescript-core/src/utils.ts",
		],
	] as const)(
		"allows process.env in linted permitted boundary: %s",
		(_, workspaceDir, filePath) => {
			expect(existsSync(join(repository, workspaceDir)), workspaceDir).toBe(
				true,
			);
			const source =
				"export function readKey() { return process.env.API_KEY; }\n";
			const result = lintFixture(workspaceDir, filePath, source);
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
		const result = lintFixture(
			"apps/ingestor",
			"apps/ingestor/vitest.config.ts",
			source,
		);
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
	functionalDetailTests,
	() => {
		test.each([
			[
				"backend capability source",
				"apps/asset",
				"apps/asset/src/capabilities/example/handler.ts",
			],
			[
				"composition root",
				"apps/factory",
				"apps/factory/src/composition/example.ts",
			],
			[
				"frontend TSX component",
				"apps/web",
				"apps/web/src/components/example.tsx",
			],
			[
				"shared package source",
				"packages/core",
				"packages/core/src/example.ts",
			],
			["repository script", "scripts", "scripts/example.ts"],
		] as const)(
			"rejects unchecked as <Type> assertion in %s with actionable diagnostic and location",
			(_, workspaceDir, filePath) => {
				const source =
					"export function parse(input: unknown) { return input as { id: string }; }\n";
				const json = lintFixture(workspaceDir, filePath, source, "json");
				expect(json.status).toBe(1);
				expect(json.checked).toBe(1);
				expect(json.skipped).toBe(0);
				const match = json.diagnostics.find(
					(diagnostic) =>
						diagnostic.category === "plugin" &&
						diagnostic.message.startsWith("noTypeAssertion:"),
				);
				expect(match).toBeDefined();
				expect(match?.location?.path).toBe(json.target);
				expect(match?.location?.start).toEqual({ line: 1, column: 48 });

				const terminal = lintFixture(
					workspaceDir,
					filePath,
					source,
					"terminal",
				);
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
				1,
			],
			[
				"as any assertion",
				"export function cast(input: unknown) { return input as any; }\n",
				1,
			],
			[
				"angle-bracket type assertion",
				"export function cast(input: unknown) { return <number>input; }\n",
				1,
			],
			[
				"assignment target assertion to unknown",
				"export function assign(target: { a: number }) { (target as unknown) = 1; }\n",
				1,
			],
			[
				"suppression without rationale",
				[
					"// biome-ignore lint/plugin/noTypeAssertion",
					"export function cast(input: unknown) { return input as number; }",
					"",
				].join("\n"),
				1,
			],
		] as const)(
			"rejects %s in production code",
			(_, source, expectedPluginErrors) => {
				const result = lintFixture(
					"apps/asset",
					"apps/asset/src/capabilities/example/handler.ts",
					source,
				);
				expect(result.status).toBe(1);
				expect(result.checked).toBe(1);
				expect(
					result.diagnostics.filter(
						(diagnostic) =>
							diagnostic.category === "plugin" &&
							diagnostic.message.startsWith("noTypeAssertion:"),
					),
				).toHaveLength(expectedPluginErrors);
			},
		);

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
			const result = lintFixture(
				"apps/asset",
				"apps/asset/src/capabilities/example/handler.ts",
				source,
			);
			expect(result.status).toBe(0);
			expect(result.checked).toBe(1);
			expect(result.skipped).toBe(0);
			expect(result.diagnostics).toStrictEqual([]);
		});

		test.each([
			["unit test file", "apps/asset", "apps/asset/test/example.test.ts"],
			["test helper file", "apps/asset", "apps/asset/test/helpers/fixture.ts"],
			["colocated spec file", "apps/asset", "apps/asset/src/example.spec.ts"],
			["frontend TSX test file", "apps/web", "apps/web/src/example.test.tsx"],
			[
				"vendored crap-typescript-core source",
				"packages/crap-typescript-core",
				"packages/crap-typescript-core/src/example.ts",
			],
		] as const)(
			"allows type assertions in excluded linted scope: %s",
			(_, workspaceDir, filePath) => {
				const source =
					"export function parse(input: unknown) { return input as { id: string }; }\n";
				const result = lintFixture(workspaceDir, filePath, source);
				expect(result.status).toBe(0);
				expect(result.checked).toBe(1);
				expect(result.skipped).toBe(0);
				expect(
					result.diagnostics.filter(
						(diagnostic) =>
							diagnostic.category === "plugin" &&
							diagnostic.message.startsWith("noTypeAssertion:"),
					),
				).toStrictEqual([]);
			},
		);

		test("excludes vendored istanbul-lib-coverage source via documented workspace boundary", () => {
			const source =
				"export function parse(input: unknown) { return input as { id: string }; }\n";
			const result = lintFixture(
				"packages/istanbul-lib-coverage",
				"packages/istanbul-lib-coverage/src/example.ts",
				source,
				"json",
				true,
			);
			expect(result.status).toBe(0);
			expect(result.checked).toBe(0);
			expect(result.diagnostics).toStrictEqual([]);
		});
	},
);
