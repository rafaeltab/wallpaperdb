import {
	configDefaults,
	mergeConfig,
	type ViteUserConfig,
} from "vitest/config";
import { defaults } from "./defaults.js";
import { TestTagPolicy, testingGlossaryTags } from "./test-tags.js";
import { VitestTestExecutions } from "./vitest-test-executions.js";

type ConfiguredReporter = NonNullable<
	NonNullable<ViteUserConfig["test"]>["reporters"]
>;

function withReporter<T extends ViteUserConfig>(
	config: T,
	type: new (...args: never[]) => object,
	create: () => ConfiguredReporter,
): T {
	const configured = config.test?.reporters;
	const reporters = Array.isArray(configured)
		? configured
		: configured
			? [configured]
			: configDefaults.reporters;
	if (reporters.some((reporter) => reporter instanceof type)) return config;
	return {
		...config,
		test: { ...config.test, reporters: [...reporters, create()] },
	};
}

function withTestExecutions<T extends ViteUserConfig>(config: T): T {
	const directory = process.env.CI_PERFORMANCE_TEST_CAPTURE_DIR;
	if (!directory) return config;
	return withReporter(
		config,
		VitestTestExecutions,
		() => new VitestTestExecutions(directory),
	);
}

/** Defines TESTING_GLOSSARY.md tags and fails runs containing misclassified tests. */
function withTestTags<T extends ViteUserConfig>(config: T): T {
	return withReporter(
		{
			...config,
			test: {
				...config.test,
				tags: [...(config.test?.tags ?? []), ...testingGlossaryTags],
			},
		},
		TestTagPolicy,
		() => new TestTagPolicy(),
	);
}

interface NativeConfigOptions {
	source?: boolean;
	/** Requires every test to carry a valid TESTING_GLOSSARY.md classification. */
	testTags?: boolean;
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
	{ source = false, testTags = false }: NativeConfigOptions = {},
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
	const native = mergeConfig(mergeConfig(defaults, config), {
		test: {
			experimental: { viteModuleRunner: false, nodeLoader: false },
			...(source && { execArgv: ["--import", import.meta.resolve("tsx")] }),
		},
	});
	return withTestExecutions(testTags ? withTestTags(native) : native);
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
