import {
	configDefaults,
	mergeConfig,
	type ViteUserConfig,
} from "vitest/config";
import { defaults } from "./defaults.js";
import { VitestTestExecutions } from "./vitest-test-executions.js";

function withTestExecutions<T extends ViteUserConfig>(config: T): T {
	const directory = process.env.CI_PERFORMANCE_TEST_CAPTURE_DIR;
	if (!directory) return config;
	const configured = config.test?.reporters;
	const reporters = Array.isArray(configured)
		? configured
		: configured
			? [configured]
			: configDefaults.reporters;
	if (reporters.some((reporter) => reporter instanceof VitestTestExecutions))
		return config;
	return {
		...config,
		test: {
			...config.test,
			reporters: [...reporters, new VitestTestExecutions(directory)],
		},
	};
}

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
	return withTestExecutions(
		mergeConfig(mergeConfig(defaults, config), {
			test: {
				experimental: { viteModuleRunner: false, nodeLoader: false },
				...(source && { execArgv: ["--import", import.meta.resolve("tsx")] }),
			},
		}),
	);
}

interface BrowserTestConfig {
	test?: { browser?: { enabled?: boolean }; projects?: unknown };
}

export function defineBrowserConfig<T extends BrowserTestConfig>(config: T) {
	if (!config.test?.browser?.enabled || config.test.projects)
		throw new Error("defineBrowserConfig requires a single browser project");
	return withTestExecutions(
		mergeConfig<typeof defaults, BrowserTestConfig>(defaults, config),
	);
}

export function defineWebConfig(config: object) {
	return withTestExecutions(
		mergeConfig(mergeConfig(defaults, config), {
			test: { experimental: { viteModuleRunner: true } },
		}),
	);
}

export { compiledDependencySources } from "./defaults.js";
