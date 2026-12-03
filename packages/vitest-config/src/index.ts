import { mergeConfig, type ViteUserConfig } from "vitest/config";
import { defaults } from "./defaults.js";

interface NativeConfigOptions {
	source?: boolean;
}

interface NativeTestConfig {
	test?: { projects?: readonly unknown[] };
}

export function defineNativeConfig(
	config: ViteUserConfig,
	options?: NativeConfigOptions,
): ViteUserConfig;
export function defineNativeConfig<T extends object>(
	config: T,
	options?: NativeConfigOptions,
): T;
export function defineNativeConfig(
	config: NativeTestConfig,
	{ source = false }: NativeConfigOptions = {},
) {
	for (const project of config.test?.projects ?? []) {
		if (
			!project ||
			typeof project !== "object" ||
			!("extends" in project) ||
			project.extends !== true
		) {
			throw new Error("Native Vitest projects must use extends: true");
		}
	}
	return mergeConfig(mergeConfig(defaults, config), {
		test: {
			experimental: { viteModuleRunner: false, nodeLoader: false },
			...(source && {
				execArgv: [
					"--import",
					new URL("./register-source-loader.js", import.meta.url).href,
				],
			}),
		},
	});
}

interface BrowserTestConfig {
	test?: { browser?: { enabled?: boolean }; projects?: unknown };
}

export function defineBrowserConfig<T extends BrowserTestConfig>(config: T) {
	if (!config.test?.browser?.enabled || config.test.projects)
		throw new Error("defineBrowserConfig requires a single browser project");
	return mergeConfig<typeof defaults, BrowserTestConfig>(defaults, config);
}

export function defineWebConfig(config: object) {
	return mergeConfig(mergeConfig(defaults, config), {
		test: { experimental: { viteModuleRunner: true } },
	});
}

export { compiledDependencySources } from "./defaults.js";
