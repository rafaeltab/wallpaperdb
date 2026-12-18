import fs from "node:fs";

/** The lint:architecture script every checked workspace declares. */
export const checkScript =
	'pnpm --filter @wallpaperdb/architecture-checker --fail-if-no-match run check "$PWD"';

export interface ArchitectureConfig {
	readonly capabilitiesPackage?: string;
	readonly adapterPackages: readonly string[];
	readonly sharedAdapterPackages: readonly string[];
	readonly publicModules: readonly string[];
	readonly sharedAdapterModules: readonly string[];
	readonly allowedCapabilityDependencies: Readonly<
		Record<string, readonly string[]>
	>;
}

export interface ParsedArchitectureConfig {
	readonly config?: ArchitectureConfig;
	readonly errors: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyModulePath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		!value.startsWith("/") &&
		!value.endsWith("/") &&
		!value.includes("..")
	);
}

function isAdapterModulePath(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const match = /^adapters\/([^/\\]+)$/.exec(value);
	return match !== null && match[1] !== "." && match[1] !== "..";
}

function parsePublicModules(
	applicationName: string,
	raw: Record<string, unknown>,
	errors: string[],
): string[] {
	const value = raw.publicModules;
	if (!Array.isArray(value) || !value.every(isNonEmptyModulePath)) {
		errors.push(
			`${applicationName}: quality.config.json requires publicModules as an array of relative module paths`,
		);
		return [];
	}
	return value;
}

function parseSharedAdapterModules(
	applicationName: string,
	raw: Record<string, unknown>,
	errors: string[],
): string[] {
	const value = raw.sharedAdapterModules;
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every(isAdapterModulePath)) {
		errors.push(
			`${applicationName}: quality.config.json sharedAdapterModules entries must be adapter module paths under adapters/<name>`,
		);
		return [];
	}
	return value;
}

function parseAllowedCapabilityDependencies(
	applicationName: string,
	raw: Record<string, unknown>,
	errors: string[],
): Record<string, readonly string[]> {
	const value = raw.allowedCapabilityDependencies;
	if (value === undefined) return {};
	if (!isPlainRecord(value)) {
		errors.push(
			`${applicationName}: quality.config.json allowedCapabilityDependencies must map capability names to string arrays`,
		);
		return {};
	}
	const result: Record<string, readonly string[]> = {};
	for (const [capabilityName, dependencies] of Object.entries(value)) {
		if (
			!Array.isArray(dependencies) ||
			!dependencies.every((item): item is string => typeof item === "string")
		) {
			errors.push(
				`${applicationName}: quality.config.json allowedCapabilityDependencies.${capabilityName} must be an array of package names`,
			);
			continue;
		}
		result[capabilityName] = dependencies;
	}
	return result;
}

function parseCapabilitiesPackage(
	applicationName: string,
	raw: Record<string, unknown>,
	errors: string[],
): string | undefined {
	const value = raw.capabilitiesPackage;
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length === 0) {
		errors.push(
			`${applicationName}: capabilitiesPackage must be a non-empty package name`,
		);
		return undefined;
	}
	return value;
}

const packageNamePattern = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/;

function parsePackageList(
	applicationName: string,
	raw: Record<string, unknown>,
	key: "adapterPackages" | "sharedAdapterPackages",
	errors: string[],
): string[] {
	const value = raw[key];
	if (value === undefined) return [];
	if (
		!Array.isArray(value) ||
		!value.every(
			(item): item is string =>
				typeof item === "string" && packageNamePattern.test(item),
		) ||
		new Set(value).size !== value.length
	) {
		errors.push(
			`${applicationName}: quality.config.json ${key} must be an array of unique package names`,
		);
		return [];
	}
	return value;
}

function delegatedPackageErrors(
	applicationName: string,
	capabilitiesPackage: string | undefined,
	adapterPackages: readonly string[],
	sharedAdapterPackages: readonly string[],
): string[] {
	const errors: string[] = [];
	if (
		(adapterPackages.length > 0 || sharedAdapterPackages.length > 0) &&
		capabilitiesPackage === undefined
	) {
		errors.push(
			`${applicationName}: adapterPackages and sharedAdapterPackages require capabilitiesPackage`,
		);
	}
	for (const name of adapterPackages) {
		if (sharedAdapterPackages.includes(name)) {
			errors.push(
				`${applicationName}: ${name} cannot be both an adapter package and a shared adapter package`,
			);
		}
	}
	for (const name of [...adapterPackages, ...sharedAdapterPackages]) {
		if (name === capabilitiesPackage) {
			errors.push(
				`${applicationName}: capabilitiesPackage ${name} cannot also be an adapter package`,
			);
		}
	}
	return errors;
}

export function parseArchitectureConfig(
	applicationName: string,
	configFile: string,
): ParsedArchitectureConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
	} catch {
		return {
			errors: [
				`${applicationName}: quality.config.json must be a valid JSON object`,
			],
		};
	}
	if (!isPlainRecord(parsed)) {
		return {
			errors: [
				`${applicationName}: quality.config.json must be a valid JSON object`,
			],
		};
	}
	const errors: string[] = [];
	if (parsed.capabilities !== undefined) {
		errors.push(
			`${applicationName}: remove the capabilities list; src/capabilities defines capability ownership`,
		);
	}
	const publicModules = parsePublicModules(applicationName, parsed, errors);
	const sharedAdapterModules = parseSharedAdapterModules(
		applicationName,
		parsed,
		errors,
	);
	const allowedCapabilityDependencies = parseAllowedCapabilityDependencies(
		applicationName,
		parsed,
		errors,
	);
	const capabilitiesPackage = parseCapabilitiesPackage(
		applicationName,
		parsed,
		errors,
	);
	const adapterPackages = parsePackageList(
		applicationName,
		parsed,
		"adapterPackages",
		errors,
	);
	const sharedAdapterPackages = parsePackageList(
		applicationName,
		parsed,
		"sharedAdapterPackages",
		errors,
	);
	errors.push(
		...delegatedPackageErrors(
			applicationName,
			capabilitiesPackage,
			adapterPackages,
			sharedAdapterPackages,
		),
	);
	return {
		config: {
			capabilitiesPackage,
			adapterPackages,
			sharedAdapterPackages,
			publicModules,
			sharedAdapterModules,
			allowedCapabilityDependencies,
		},
		errors,
	};
}

export function readPackageScripts(packageFile: string): {
	readonly scripts?: Readonly<Record<string, unknown>>;
	readonly valid: boolean;
} {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(packageFile, "utf8"));
	} catch {
		return { valid: false };
	}
	if (!isPlainRecord(parsed)) return { valid: false };
	if (parsed.scripts === undefined) return { scripts: {}, valid: true };
	if (!isPlainRecord(parsed.scripts)) return { valid: false };
	return { scripts: parsed.scripts, valid: true };
}
