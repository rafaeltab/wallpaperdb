import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
	checkScript,
	parseArchitectureConfig,
	readPackageScripts,
} from "./config.ts";
import {
	checkSharedPackageImport,
	files,
	importPaths,
	isInsideDirectory,
	type SharedPackageSpec,
} from "./exports.ts";
import {
	isDelegatingComposition,
	readManifest,
	type WorkspacePackage,
	workspacePackages,
} from "./packages.ts";

/** A checked workspace that other workspaces must reach only through its interface. */
interface Boundary {
	readonly name: string;
	readonly directory: string;
	readonly check: (
		filename: string,
		specifier: string,
		location: string,
	) => string | undefined;
}

interface Discovery {
	readonly errors: string[];
	readonly boundaries: Boundary[];
	checked: number;
}

function subdirectories(directory: string) {
	if (!fs.existsSync(directory)) return [];
	return fs
		.readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => ({
			name: entry.name,
			directory: path.join(directory, entry.name),
		}));
}

function applicationBoundary(
	applicationName: string,
	directory: string,
	packageName: unknown,
): Boundary {
	const name =
		typeof packageName === "string" && packageName.length > 0
			? packageName
			: undefined;
	return {
		name: applicationName,
		directory,
		check(filename, specifier, location) {
			const target = specifier.startsWith(".")
				? path.resolve(path.dirname(filename), specifier)
				: undefined;
			return (name !== undefined &&
				(specifier === name || specifier.startsWith(`${name}/`))) ||
				isInsideDirectory(target, directory)
				? `${location}: another workspace must communicate with the ${applicationName} through its external contracts`
				: undefined;
		},
	};
}

function packageBoundary(pkg: SharedPackageSpec): Boundary {
	return {
		name: pkg.name,
		directory: pkg.directory,
		check: (filename, specifier, location) =>
			checkSharedPackageImport(filename, specifier, pkg, location, "workspace"),
	};
}

function isBackendApplication(
	directory: string,
	isDelegating: (packageFile: string) => boolean,
) {
	const packageFile = path.join(directory, "package.json");
	const packageInfo = fs.existsSync(packageFile)
		? readPackageScripts(packageFile)
		: undefined;
	return (
		fs.existsSync(path.join(directory, "Dockerfile")) ||
		fs.existsSync(path.join(directory, "src", "capabilities")) ||
		fs.existsSync(path.join(directory, "quality.config.json")) ||
		(packageInfo?.valid === true &&
			packageInfo.scripts?.["lint:architecture"] !== undefined) ||
		isDelegating(packageFile)
	);
}

function discoverApplications(repo: string, discovery: Discovery) {
	// An application that delegates its capabilities to a checked package has no
	// src/capabilities of its own, so its dependencies identify it as a backend.
	const packagesByName = workspacePackages(repo);
	const capabilityPackageNames = new Set(
		[...packagesByName]
			.filter(([, pkg]) =>
				fs.existsSync(path.join(pkg.directory, "quality.config.json")),
			)
			.map(([name]) => name),
	);
	const isDelegating = (packageFile: string) => {
		const manifest = readManifest(packageFile);
		return (
			manifest !== undefined &&
			isDelegatingComposition(manifest, packagesByName, capabilityPackageNames)
		);
	};
	for (const { name, directory } of subdirectories(path.join(repo, "apps"))) {
		const packageFile = path.join(directory, "package.json");
		if (fs.existsSync(packageFile)) {
			discovery.boundaries.push(
				applicationBoundary(name, directory, readManifest(packageFile)?.name),
			);
		}
		if (!isBackendApplication(directory, isDelegating)) continue;
		discovery.checked++;
		checkApplicationOptIn(name, directory, discovery);
	}
}

function checkApplicationOptIn(
	name: string,
	directory: string,
	{ errors }: Discovery,
) {
	const packageFile = path.join(directory, "package.json");
	const configFile = path.join(directory, "quality.config.json");
	const capabilitiesPath = path.join(directory, "src", "capabilities");
	if (
		fs.existsSync(capabilitiesPath) &&
		!fs.statSync(capabilitiesPath).isDirectory()
	) {
		errors.push(`${name}: src/capabilities must be a directory`);
	}
	if (!fs.existsSync(packageFile) || !fs.existsSync(configFile)) {
		errors.push(
			`${name}: backend application requires package.json and quality.config.json`,
		);
		return;
	}
	const packageInfo = readPackageScripts(packageFile);
	if (!packageInfo.valid) {
		errors.push(
			`${name}: package.json must be a valid JSON object with a scripts map`,
		);
	} else if (packageInfo.scripts?.["lint:architecture"] !== checkScript) {
		errors.push(
			`${name}: backend application requires lint:architecture using the shared checker`,
		);
	}
	errors.push(...parseArchitectureConfig(name, configFile).errors);
}

function discoverCapabilityPackages(repo: string, discovery: Discovery) {
	for (const { name, directory } of subdirectories(
		path.join(repo, "packages"),
	)) {
		const configFile = path.join(directory, "quality.config.json");
		if (!fs.existsSync(configFile)) continue;
		discovery.checked++;
		const packageFile = path.join(directory, "package.json");
		if (!fs.existsSync(packageFile)) {
			discovery.errors.push(
				`${name}: capability package with quality.config.json requires package.json`,
			);
			continue;
		}
		const manifest: WorkspacePackage["manifest"] = JSON.parse(
			fs.readFileSync(packageFile, "utf8"),
		);
		const scripts = readPackageScripts(packageFile).scripts ?? {};
		if (scripts["lint:architecture"] !== checkScript) {
			discovery.errors.push(
				`${name}: capability package requires lint:architecture using the shared checker`,
			);
		}
		discovery.errors.push(...parseArchitectureConfig(name, configFile).errors);
		if (typeof manifest.name === "string" && manifest.name.length > 0) {
			discovery.boundaries.push(
				packageBoundary({
					name: manifest.name,
					directory,
					exports: manifest.exports,
				}),
			);
		}
	}
}

function checkBoundaryCrossings(
	repo: string,
	boundaries: readonly Boundary[],
	errors: string[],
) {
	for (const group of ["apps", "packages"]) {
		for (const workspace of subdirectories(path.join(repo, group))) {
			const targets = boundaries.filter(
				(boundary) => boundary.directory !== workspace.directory,
			);
			if (targets.length === 0) continue;
			for (const directoryName of ["src", "test", "scripts"]) {
				const directory = path.join(workspace.directory, directoryName);
				if (!fs.existsSync(directory)) continue;
				for (const filename of files(directory)) {
					checkFileCrossings(repo, filename, targets, errors);
				}
			}
		}
	}
}

function checkFileCrossings(
	repo: string,
	filename: string,
	targets: readonly Boundary[],
	errors: string[],
) {
	const source = ts.createSourceFile(
		filename,
		fs.readFileSync(filename, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	const location = path.relative(repo, filename);
	for (const { specifier } of importPaths(source)) {
		for (const target of targets) {
			const violation = target.check(filename, specifier, location);
			if (violation) errors.push(violation);
		}
	}
}

/**
 * Checks that every backend application and capability package opts in to the
 * per-workspace check, and that no workspace reaches into another one's
 * internals. Reads every workspace's manifests, configuration and sources.
 */
export function checkWorkspaces(repo: string): {
	readonly errors: readonly string[];
	readonly checked: number;
} {
	const discovery: Discovery = { errors: [], boundaries: [], checked: 0 };
	discoverApplications(repo, discovery);
	discoverCapabilityPackages(repo, discovery);
	checkBoundaryCrossings(repo, discovery.boundaries, discovery.errors);
	return { errors: discovery.errors, checked: discovery.checked };
}
