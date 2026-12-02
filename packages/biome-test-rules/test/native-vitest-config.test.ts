import { expect, test } from "vitest";
import { lint } from "./lint.ts";

const factoryConfig = "apps/factory/vitest.integration.config.coverage.ts";

const webConfig = `import { defineWebConfig } from "@wallpaperdb/vitest-config";
	export default defineWebConfig({ test: {} });`;

test("allows the Web runner in apps/web", () => {
	expect(lint(webConfig, {}, "apps/web/vitest.config.ts")).toEqual([]);
});

test.each([
	factoryConfig,
	"apps/factory/frontend/vitest.config.ts",
	"apps/web-e2e/vitest.config.ts",
	"packages/react-muuri/vitest.config.ts",
	"vitest.config.ts",
])("restricts the Web runner in %s", (filename) => {
	expect(lint(webConfig, {}, filename)).toEqual([
		expect.objectContaining({
			severity: "error",
			message: expect.stringContaining("requireNativeVitestConfig:"),
		}),
	]);
});

test.each([
	`import { defineBaseConfig } from "@wallpaperdb/vitest-config";
	export default defineBaseConfig({ test: {} });`,
	`import { defineConfig as defineNativeConfig } from "vitest/config";
	export default defineNativeConfig({ test: {} });`,
	`export default { test: {} };`,
])("requires Vitest configs to use the shared runner setup", (source) => {
	expect(lint(source, {}, factoryConfig)).toEqual([
		expect.objectContaining({
			severity: "error",
			message: expect.stringContaining("requireNativeVitestConfig:"),
		}),
	]);
});

test("allows a config built with the native helper", () => {
	expect(
		lint(
			`import { defineNativeConfig } from "@wallpaperdb/vitest-config";
			export default defineNativeConfig({ test: {} });`,
			{},
			factoryConfig,
		),
	).toEqual([]);
});

test("allows the browser helper for browser tests", () => {
	expect(
		lint(
			`import { defineBrowserConfig } from "@wallpaperdb/vitest-config";
			export default defineBrowserConfig({ test: { browser: { enabled: true } } });`,
			{},
			"apps/web/vitest.browser.config.ts",
		),
	).toEqual([]);
});

test.each([
	"viteModuleRunner",
	"'viteModuleRunner'",
	"['viteModuleRunner']",
	"nodeLoader",
])("rejects a project that overrides %s", (key) => {
	expect(
		lint(
			`import { defineNativeConfig } from "@wallpaperdb/vitest-config";
				export default defineNativeConfig({
					test: { projects: [{ test: { experimental: { ${key}: true } } }] },
				});`,
			{},
			"packages/core/vitest.config.ts",
		),
	).toEqual([
		expect.objectContaining({
			severity: "error",
			message: expect.stringContaining("noVitestRunnerOverride:"),
		}),
	]);
});
