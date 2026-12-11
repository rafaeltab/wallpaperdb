import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	parseArchitectureConfig,
	readPackageScripts,
} from "./lib/architecture-config.ts";
import {
	checkSharedPackageImport,
	files,
	importPaths,
	type SharedPackageSpec,
} from "./lib/architecture-exports.ts";
import { workspacePackages } from "./lib/architecture-packages.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const apps = path.join(repo, "apps");
const errors: string[] = [];
let checked = 0;

// An application that delegates its capabilities to a checked package has no
// src/capabilities of its own, so its dependencies identify it as a backend.
const capabilityPackageNames = new Set(
	[...workspacePackages(repo)]
		.filter(([, pkg]) =>
			fs.existsSync(path.join(pkg.directory, "quality.config.json")),
		)
		.map(([name]) => name),
);

function dependsOnCapabilityPackage(packageFile: string) {
	try {
		const manifest: unknown = JSON.parse(fs.readFileSync(packageFile, "utf8"));
		const dependencies =
			typeof manifest === "object" &&
			manifest !== null &&
			"dependencies" in manifest
				? manifest.dependencies
				: undefined;
		return (
			typeof dependencies === "object" &&
			dependencies !== null &&
			Object.keys(dependencies).some((name) => capabilityPackageNames.has(name))
		);
	} catch {
		return false;
	}
}

if (fs.existsSync(apps)) {
	for (const entry of fs.readdirSync(apps, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const application = path.join(apps, entry.name);
		const packageFile = path.join(application, "package.json");
		const configFile = path.join(application, "quality.config.json");
		const capabilitiesPath = path.join(application, "src", "capabilities");
		const hasDockerfile = fs.existsSync(path.join(application, "Dockerfile"));
		const hasCapabilities = fs.existsSync(capabilitiesPath);
		const hasQualityConfig = fs.existsSync(configFile);
		const packageInfo = fs.existsSync(packageFile)
			? readPackageScripts(packageFile)
			: undefined;
		const hasLintArchitectureScript =
			packageInfo?.valid === true &&
			packageInfo.scripts?.["lint:architecture"] !== undefined;

		if (
			!hasDockerfile &&
			!hasCapabilities &&
			!hasQualityConfig &&
			!hasLintArchitectureScript &&
			!(fs.existsSync(packageFile) && dependsOnCapabilityPackage(packageFile))
		) {
			continue;
		}

		checked++;
		if (hasCapabilities && !fs.statSync(capabilitiesPath).isDirectory()) {
			errors.push(`${entry.name}: src/capabilities must be a directory`);
		}
		if (!fs.existsSync(packageFile) || !hasQualityConfig) {
			errors.push(
				`${entry.name}: backend application requires package.json and quality.config.json`,
			);
			continue;
		}
		if (!packageInfo?.valid) {
			errors.push(
				`${entry.name}: package.json must be a valid JSON object with a scripts map`,
			);
		} else if (
			packageInfo.scripts?.["lint:architecture"] !==
			`wallpaperdb-check-architecture apps/${entry.name}`
		) {
			errors.push(
				`${entry.name}: backend application requires lint:architecture using the shared checker`,
			);
		}
		const parsedConfig = parseArchitectureConfig(entry.name, configFile);
		errors.push(...parsedConfig.errors);
	}
}

const sharedPackages: SharedPackageSpec[] = [];
const packages = path.join(repo, "packages");
if (fs.existsSync(packages)) {
	for (const entry of fs.readdirSync(packages, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const pkg = path.join(packages, entry.name);
		const configFile = path.join(pkg, "quality.config.json");
		if (!fs.existsSync(configFile)) continue;
		checked++;
		const packageFile = path.join(pkg, "package.json");
		if (!fs.existsSync(packageFile)) {
			errors.push(
				`${entry.name}: capability package with quality.config.json requires package.json`,
			);
			continue;
		}
		const packageJson = JSON.parse(fs.readFileSync(packageFile, "utf8"));
		const scripts = packageJson.scripts ?? {};
		if (
			scripts["lint:architecture"] !==
			`wallpaperdb-check-architecture packages/${entry.name}`
		) {
			errors.push(
				`${entry.name}: capability package requires lint:architecture using the shared checker`,
			);
		}
		errors.push(...parseArchitectureConfig(entry.name, configFile).errors);
		if (typeof packageJson.name === "string" && packageJson.name.length > 0) {
			sharedPackages.push({
				name: packageJson.name,
				directory: pkg,
				exports: packageJson.exports,
			});
		}
	}
}

function loadTypeScript(
	candidates: readonly string[],
): typeof import("typescript") {
	for (const candidate of candidates) {
		try {
			return createRequire(candidate)("typescript");
		} catch {
			// Try next candidate resolution root.
		}
	}
	return createRequire(import.meta.url)("typescript");
}

if (sharedPackages.length > 0) {
	const ts = loadTypeScript([
		import.meta.url,
		...sharedPackages.map((pkg) => path.join(pkg.directory, "package.json")),
	]);
	for (const group of ["apps", "packages"]) {
		const groupDir = path.join(repo, group);
		if (!fs.existsSync(groupDir)) continue;
		for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const workspace = path.join(groupDir, entry.name);
			const targets = sharedPackages.filter(
				(pkg) => pkg.directory !== workspace,
			);
			if (targets.length === 0) continue;
			for (const directoryName of ["src", "test", "scripts"]) {
				const directory = path.join(workspace, directoryName);
				if (!fs.existsSync(directory)) continue;
				for (const filename of files(directory)) {
					const source = ts.createSourceFile(
						filename,
						fs.readFileSync(filename, "utf8"),
						ts.ScriptTarget.Latest,
						true,
					);
					const location = path.relative(repo, filename);
					for (const { specifier } of importPaths(ts, source)) {
						for (const pkg of targets) {
							const violation = checkSharedPackageImport(
								filename,
								specifier,
								pkg,
								location,
								"workspace",
							);
							if (violation) errors.push(violation);
						}
					}
				}
			}
		}
	}
}

if (errors.length > 0) {
	console.error(errors.join("\n"));
	process.exitCode = 1;
} else {
	console.log(
		`Architecture checks configured for ${checked} backend applications and capability packages.`,
	);
}
