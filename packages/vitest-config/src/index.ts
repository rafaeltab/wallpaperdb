import { fileURLToPath } from "node:url";
import {
	configDefaults,
	mergeConfig,
	type ViteUserConfig,
} from "vitest/config";
import type { BrowserProviderOption } from "vitest/node";
import { acquirePreViteSlots, type DockerSlotMode } from "./coverage-slots.js";
import { defaults } from "./defaults.js";
import { serveBrowserFromNode } from "./node-served-browser.js";
import { createTestingGlossaryTags, TestTagPolicy } from "./test-tags.js";
import { VitestTestExecutions } from "./vitest-test-executions.js";

const suiteSlotSetup = fileURLToPath(
	new URL("./coverage-slots-setup.js", import.meta.url),
);
const dockerSlotSetup = fileURLToPath(
	new URL("./coverage-docker-slots-setup.js", import.meta.url),
);
const exclusiveSlotSetup = fileURLToPath(
	new URL("./coverage-exclusive-slots-setup.js", import.meta.url),
);
const browserSlotSetup = fileURLToPath(
	new URL("./coverage-browser-slots-setup.js", import.meta.url),
);

function slotSetupFile(dockerMode: DockerSlotMode): string {
	switch (dockerMode) {
		case "always":
			return browserSlotSetup;
		case "exclusive-integration":
			return exclusiveSlotSetup;
		case "integration":
			return dockerSlotSetup;
		case "none":
			return suiteSlotSetup;
	}
}

function prependGlobalSetup(
	existing: string | string[] | undefined,
	setupFile: string,
): string[] {
	const entries =
		existing === undefined
			? []
			: Array.isArray(existing)
				? existing
				: [existing];
	return entries.includes(setupFile) ? entries : [setupFile, ...entries];
}

function withPreViteSlotPlugin<T extends ViteUserConfig>(
	config: T,
	dockerMode: DockerSlotMode,
): T {
	if (!process.env.WALLPAPERDB_COVERAGE_SLOT_DIR) return config;
	const plugin = {
		name: "wallpaperdb-coverage-slots",
		enforce: "pre" as const,
		async config() {
			await acquirePreViteSlots(dockerMode);
		},
	};
	return {
		...config,
		plugins: [plugin, ...(config.plugins ?? [])],
	};
}

function withCoverageSlots<T extends ViteUserConfig>(
	config: T,
	dockerMode: DockerSlotMode,
): T {
	if (!process.env.WALLPAPERDB_COVERAGE_SLOT_DIR) return config;
	const setupFile = slotSetupFile(dockerMode);
	const projects = config.test?.projects?.map((project) => {
		if (
			!project ||
			typeof project !== "object" ||
			!("test" in project) ||
			!project.test ||
			typeof project.test !== "object" ||
			!("globalSetup" in project.test) ||
			project.test.globalSetup === undefined
		) {
			return project;
		}
		return {
			...project,
			test: {
				...project.test,
				globalSetup: prependGlobalSetup(project.test.globalSetup, setupFile),
			},
		};
	});
	return {
		...config,
		test: {
			...config.test,
			globalSetup: prependGlobalSetup(config.test?.globalSetup, setupFile),
			...(projects ? { projects } : {}),
		},
	};
}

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

/** Defines TESTING_GLOSSARY.md tags and fails runs containing misclassified tests; every shared config applies it. */
function withTestTags<T extends ViteUserConfig>(config: T): T {
	return withReporter(
		{
			...config,
			test: {
				...config.test,
				tags: [...(config.test?.tags ?? []), ...createTestingGlossaryTags()],
			},
		},
		TestTagPolicy,
		() => new TestTagPolicy(),
	);
}

function finalizeConfig<T extends ViteUserConfig>(
	config: T,
	dockerMode: DockerSlotMode = "none",
): T {
	return withPreViteSlotPlugin(
		withCoverageSlots(withTestExecutions(withTestTags(config)), dockerMode),
		dockerMode,
	);
}

interface NativeConfigOptions {
	source?: boolean;
	docker?: boolean;
	exclusive?: boolean;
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
	{
		source = false,
		docker = false,
		exclusive = false,
	}: NativeConfigOptions = {},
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
	const slotMode: DockerSlotMode = exclusive
		? "exclusive-integration"
		: docker
			? "integration"
			: "none";
	return finalizeConfig(native, slotMode);
}

interface BrowserTestConfig {
	test?: {
		browser?: { enabled?: boolean; provider?: object };
		projects?: unknown;
	};
}

// Peer variants of Vitest give callers separate, incompatible provider types.
function isProviderOption(provider: object): provider is BrowserProviderOption {
	return "providerFactory" in provider;
}

export function defineBrowserConfig<T extends BrowserTestConfig>(config: T) {
	if (!config.test?.browser?.enabled || config.test.projects)
		throw new Error("defineBrowserConfig requires a single browser project");
	const { provider } = config.test.browser;
	return finalizeConfig(
		mergeConfig(
			mergeConfig<typeof defaults, BrowserTestConfig>(defaults, config),
			provider && isProviderOption(provider)
				? {
						test: {
							browser: {
								provider: serveBrowserFromNode(provider),
							},
						},
					}
				: {},
		),
		"always",
	);
}

export function defineWebConfig(config: object) {
	return finalizeConfig(
		mergeConfig(mergeConfig(defaults, config), {
			test: { experimental: { viteModuleRunner: true } },
		}),
	);
}

export { compiledDependencySources } from "./defaults.js";
export { testTagViolations } from "./test-tags.js";
