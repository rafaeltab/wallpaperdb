import { beforeAll, describe, expect, test } from "vitest";
import { type Diagnostic, lint, type LintCase } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const factoryConfig = "apps/factory/vitest.config.ts";

const webConfig = `import { defineWebConfig } from "@wallpaperdb/vitest-config";
	export default defineWebConfig({ test: {} });`;

const restrictedWebFilenames = [
	factoryConfig,
	"apps/factory/frontend/vitest.config.ts",
	"apps/web-e2e/vitest.config.ts",
	"packages/react-muuri/vitest.config.ts",
	"vitest.config.ts",
] as const;

const invalidRunnerSources = [
	`import { defineBaseConfig } from "@wallpaperdb/vitest-config";
	export default defineBaseConfig({ test: {} });`,
	`import { defineConfig as defineNativeConfig } from "vitest/config";
	export default defineNativeConfig({ test: {} });`,
	`export default { test: {} };`,
] as const;

const runnerOverrideKeys = [
	"viteModuleRunner",
	"'viteModuleRunner'",
	"['viteModuleRunner']",
	"nodeLoader",
] as const;

describe("native Vitest config Biome rules", functionalDetailTests, () => {
	const cases: LintCase[] = [
		{ source: webConfig, filename: "apps/web/vitest.config.ts" },
		...restrictedWebFilenames.map((filename) => ({
			source: webConfig,
			filename,
		})),
		...invalidRunnerSources.map((source) => ({
			source,
			filename: factoryConfig,
		})),
		{
			source: `import { defineNativeConfig } from "@wallpaperdb/vitest-config";
			export default defineNativeConfig({ test: {} });`,
			filename: factoryConfig,
		},
		{
			source: `import { defineBrowserConfig } from "@wallpaperdb/vitest-config";
			export default defineBrowserConfig({ test: { browser: { enabled: true } } });`,
			filename: "apps/web/vitest.browser.config.ts",
		},
		...runnerOverrideKeys.map((key) => ({
			source: `import { defineNativeConfig } from "@wallpaperdb/vitest-config";
				export default defineNativeConfig({
					test: { projects: [{ test: { experimental: { ${key}: true } } }] },
				});`,
			filename: "packages/core/vitest.config.ts",
		})),
	];

	let results: Diagnostic[][] = [];

	beforeAll(() => {
		results = lint(cases);
	});

	test("allows the Web runner in apps/web", () => {
		expect(results[0]).toEqual([]);
	});

	test.each(
		restrictedWebFilenames.map((filename, index) => [filename, index + 1]),
	)("restricts the Web runner in %s", (_, index) => {
		expect(results[index]).toEqual([
			expect.objectContaining({
				severity: "error",
				message: expect.stringContaining("requireNativeVitestConfig:"),
			}),
		]);
	});

	const invalidRunnerOffset = 1 + restrictedWebFilenames.length;
	test.each(
		invalidRunnerSources.map((source, index) => [
			source,
			invalidRunnerOffset + index,
		]),
	)("requires Vitest configs to use the shared runner setup", (_, index) => {
		expect(results[index]).toEqual([
			expect.objectContaining({
				severity: "error",
				message: expect.stringContaining("requireNativeVitestConfig:"),
			}),
		]);
	});

	const nativeHelperIndex = invalidRunnerOffset + invalidRunnerSources.length;
	test("allows a config built with the native helper", () => {
		expect(results[nativeHelperIndex]).toEqual([]);
	});

	const browserHelperIndex = nativeHelperIndex + 1;
	test("allows the browser helper for browser tests", () => {
		expect(results[browserHelperIndex]).toEqual([]);
	});

	const overrideOffset = browserHelperIndex + 1;
	test.each(
		runnerOverrideKeys.map((key, index) => [key, overrideOffset + index]),
	)("rejects a project that overrides %s", (_, index) => {
		expect(results[index]).toEqual([
			expect.objectContaining({
				severity: "error",
				message: expect.stringContaining("noVitestRunnerOverride:"),
			}),
		]);
	});
});
