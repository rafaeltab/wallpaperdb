import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const factoryConfig = "apps/factory/vitest.config.ts";

const webConfig = `import { defineWebConfig } from "@wallpaperdb/vitest-config";
	export default defineWebConfig({ test: {} });`;

test("allows the Web runner in apps/web", functionalDetailTests, () => {
	expect(lint(webConfig, {}, "apps/web/vitest.config.ts")).toEqual([]);
});

test("restricts the Web runner outside apps/web", functionalDetailTests, () => {
	const filenames = [
		factoryConfig,
		"packages/factory-frontend/vitest.config.ts",
		"apps/web-e2e/vitest.config.ts",
		"packages/react-muuri/vitest.config.ts",
		"vitest.config.ts",
	];
	const results = lint(
		filenames.map((filename) => ({ source: webConfig, filename })),
	);
	for (const [index, filename] of filenames.entries()) {
		expect(results[index], filename).toEqual([
			expect.objectContaining({
				severity: "error",
				message: expect.stringContaining("requireNativeVitestConfig:"),
			}),
		]);
	}
});

test(
	"requires Vitest configs to use the shared runner setup",
	functionalDetailTests,
	() => {
		const sources = [
			`import { defineBaseConfig } from "@wallpaperdb/vitest-config";
	export default defineBaseConfig({ test: {} });`,
			`import { defineConfig as defineNativeConfig } from "vitest/config";
	export default defineNativeConfig({ test: {} });`,
			`export default { test: {} };`,
		];
		const results = lint(
			sources.map((source) => ({ source, filename: factoryConfig })),
		);
		for (const [index, source] of sources.entries()) {
			expect(results[index], source).toEqual([
				expect.objectContaining({
					severity: "error",
					message: expect.stringContaining("requireNativeVitestConfig:"),
				}),
			]);
		}
	},
);

test(
	"allows a config built with the native helper",
	functionalDetailTests,
	() => {
		expect(
			lint(
				`import { defineNativeConfig } from "@wallpaperdb/vitest-config";
			export default defineNativeConfig({ test: {} });`,
				{},
				factoryConfig,
			),
		).toEqual([]);
	},
);

test(
	"allows the browser helper for browser tests",
	functionalDetailTests,
	() => {
		expect(
			lint(
				`import { defineBrowserConfig } from "@wallpaperdb/vitest-config";
			export default defineBrowserConfig({ test: { browser: { enabled: true } } });`,
				{},
				"apps/web/vitest.browser.config.ts",
			),
		).toEqual([]);
	},
);

test(
	"rejects a project that overrides runner settings",
	functionalDetailTests,
	() => {
		const keys = [
			"viteModuleRunner",
			"'viteModuleRunner'",
			"['viteModuleRunner']",
			"nodeLoader",
		];
		const results = lint(
			keys.map((key) => ({
				source: `import { defineNativeConfig } from "@wallpaperdb/vitest-config";
				export default defineNativeConfig({
					test: { projects: [{ test: { experimental: { ${key}: true } } }] },
				});`,
				filename: "packages/core/vitest.config.ts",
			})),
		);
		for (const [index, key] of keys.entries()) {
			expect(results[index], key).toEqual([
				expect.objectContaining({
					severity: "error",
					message: expect.stringContaining("noVitestRunnerOverride:"),
				}),
			]);
		}
	},
);
