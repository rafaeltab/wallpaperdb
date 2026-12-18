import fs from "node:fs";
import path from "node:path";
import type ts from "typescript";
import { type ArchitectureConfig, parseArchitectureConfig } from "./config.ts";
import {
	checkEntryPoint,
	checkImport,
	checkServiceKeyPlacement,
	type ImportSite,
} from "./application-rules.ts";
import {
	checkSharedPackageImport,
	files,
	importPaths,
	type SharedPackageSpec,
	validateCapabilityPackageExports,
} from "./exports.ts";
import { ApplicationLayout, resolveLocalModule } from "./layout.ts";
import {
	checkDelegatedLayout,
	findWorkspacePackage,
	symbolForMessage,
	symbolForNodes,
	type WorkspacePackage,
} from "./packages.ts";

const emptyConfig: ArchitectureConfig = {
	publicModules: [],
	sharedAdapterModules: [],
	adapterPackages: [],
	sharedAdapterPackages: [],
	allowedCapabilityDependencies: {},
};

interface Application {
	readonly repo: string;
	readonly directory: string;
	readonly name: string;
	readonly isSharedPackage: boolean;
	readonly manifest: Record<string, unknown> & {
		dependencies?: Record<string, string>;
		exports?: unknown;
	};
	readonly config: ArchitectureConfig;
}

function lintArchitectureScript(manifest: Record<string, unknown>) {
	const scripts = manifest.scripts;
	return typeof scripts === "object" &&
		scripts !== null &&
		"lint:architecture" in scripts
		? scripts["lint:architecture"]
		: undefined;
}

function checkCapabilitiesPackage(
	application: Application,
	errors: string[],
): SharedPackageSpec | undefined {
	const { name, config, manifest, repo } = application;
	const targetName = config.capabilitiesPackage;
	if (targetName === undefined) return undefined;
	if (application.isSharedPackage) {
		errors.push(
			`${name}: shared capability packages must own src/capabilities directly, not set capabilitiesPackage`,
		);
		return undefined;
	}
	if (!manifest.dependencies?.[targetName]) {
		errors.push(
			`${name}: capabilitiesPackage ${targetName} must be declared in dependencies`,
		);
	}
	const matched = findWorkspacePackage(repo, targetName);
	const spec = matched
		? checkLinkedPackage(name, targetName, matched, errors)
		: undefined;
	if (!matched) {
		errors.push(
			`${name}: capabilitiesPackage ${targetName} was not found under packages/`,
		);
	}
	errors.push(
		...checkDelegatedLayout({
			repo,
			applicationName: name,
			applicationManifest: manifest,
			capabilitiesPackage: targetName,
			adapterPackages: config.adapterPackages,
			sharedAdapterPackages: config.sharedAdapterPackages,
		}),
	);
	return spec;
}

function checkLinkedPackage(
	name: string,
	targetName: string,
	matched: WorkspacePackage,
	errors: string[],
): SharedPackageSpec {
	const expectedScript = `wallpaperdb-check-architecture packages/${path.basename(matched.directory)}`;
	if (!fs.existsSync(path.join(matched.directory, "quality.config.json"))) {
		errors.push(
			`${name}: capabilitiesPackage ${targetName} requires quality.config.json`,
		);
	}
	if (lintArchitectureScript(matched.manifest) !== expectedScript) {
		errors.push(
			`${name}: capabilitiesPackage ${targetName} requires lint:architecture set to "${expectedScript}"`,
		);
	}
	return {
		name: targetName,
		directory: matched.directory,
		exports: matched.manifest.exports,
	};
}

function checkCapabilityDirectories(
	application: Application,
	layout: ApplicationLayout,
	errors: string[],
) {
	const { name } = application;
	if (!fs.existsSync(layout.capabilitiesRoot)) {
		if (!application.config.capabilitiesPackage) {
			errors.push(`${name}: src/capabilities is required`);
		}
		return;
	}
	for (const entry of fs.readdirSync(layout.capabilitiesRoot, {
		withFileTypes: true,
	})) {
		if (!entry.isDirectory()) {
			errors.push(
				`${name}: src/capabilities/${entry.name} must belong to a capability directory`,
			);
			continue;
		}
		layout.capabilityNames.add(entry.name);
		for (const required of ["index.ts", "contract.ts"]) {
			if (
				!fs.existsSync(path.join(layout.capabilitiesRoot, entry.name, required))
			) {
				errors.push(
					`${name}: capability ${entry.name} requires src/capabilities/${entry.name}/${required}`,
				);
			}
		}
	}
	if (application.isSharedPackage) {
		errors.push(
			...validateCapabilityPackageExports(name, application.manifest.exports),
		);
	}
}

function lineOf(source: ts.SourceFile, node: ts.Node) {
	return source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

function checkSourceFile(
	application: Application,
	layout: ApplicationLayout,
	capabilitiesPackage: SharedPackageSpec | undefined,
	filename: string,
	graph: Map<string, string[]>,
	errors: string[],
) {
	const source = layout.parse(filename);
	const location = (node: ts.Node) =>
		`${path.relative(application.repo, filename)}:${lineOf(source, node)}`;
	if (layout.isSource(filename)) {
		for (const node of symbolForNodes(source)) {
			errors.push(symbolForMessage(location(node), application.name));
		}
	}
	const owner = layout.capability(filename);
	for (const { specifier, node } of importPaths(source)) {
		const site: ImportSite = {
			filename,
			specifier,
			node,
			owner,
			location: location(node),
			resolved: resolveLocalModule(specifier, filename),
		};
		if (capabilitiesPackage) {
			const violation = checkSharedPackageImport(
				filename,
				specifier,
				capabilitiesPackage,
				site.location,
				"application",
			);
			if (violation) errors.push(violation);
		}
		errors.push(...checkImport(application, layout, site));
		if (site.resolved && layout.isSource(site.resolved)) {
			graph.get(filename)?.push(site.resolved);
		}
	}
	if (owner === undefined) return;
	errors.push(
		...(filename === layout.capabilityEntry(owner)
			? checkEntryPoint(source, location)
			: layout.isContractModule(owner, filename)
				? []
				: checkServiceKeyPlacement(
						layout.capabilityRelativePath(owner, filename),
						source,
						location,
					)),
	);
}

function findCycles(
	src: string,
	sourceFiles: readonly string[],
	graph: ReadonlyMap<string, readonly string[]>,
) {
	const errors: string[] = [];
	const visited = new Set<string>();
	const active = new Set<string>();
	function visit(filename: string, trail: readonly string[]) {
		if (active.has(filename)) {
			errors.push(
				`Dependency cycle: ${[...trail, filename].map((item) => path.relative(src, item)).join(" -> ")}`,
			);
			return;
		}
		if (visited.has(filename)) return;
		active.add(filename);
		for (const dependency of graph.get(filename) ?? []) {
			visit(dependency, [...trail, filename]);
		}
		active.delete(filename);
		visited.add(filename);
	}
	for (const filename of sourceFiles) visit(filename, []);
	return errors;
}

function readApplication(repo: string, target: string) {
	const directory = path.resolve(repo, target);
	const name = path.basename(directory);
	const parsed = parseArchitectureConfig(
		name,
		path.join(directory, "quality.config.json"),
	);
	const application: Application = {
		repo,
		directory,
		name,
		isSharedPackage:
			path.relative(repo, directory).split(path.sep)[0] === "packages",
		manifest: JSON.parse(
			fs.readFileSync(path.join(directory, "package.json"), "utf8"),
		),
		config: parsed.config ?? emptyConfig,
	};
	return { application, errors: [...parsed.errors] };
}

/**
 * Checks one backend application or shared capability package, given as a
 * path relative to the repository root such as `apps/gateway`. Reads only that
 * workspace, plus the manifests and sources of a delegated capabilities package
 * and its adapter packages. Returns one message per violation.
 */
export function checkApplication(repo: string, target: string): string[] {
	const { application, errors } = readApplication(repo, target);
	const layout = new ApplicationLayout(
		application.directory,
		application.config,
	);
	for (const sharedAdapter of application.config.sharedAdapterModules) {
		if (!fs.existsSync(path.join(layout.src, sharedAdapter, "index.ts"))) {
			errors.push(
				`${application.name}: shared adapter module ${sharedAdapter} requires src/${sharedAdapter}/index.ts`,
			);
		}
	}
	const capabilitiesPackage = checkCapabilitiesPackage(application, errors);
	checkCapabilityDirectories(application, layout, errors);
	const sourceFiles = files(layout.src);
	const testDirectory = path.join(application.directory, "test");
	const testFiles = fs.existsSync(testDirectory) ? files(testDirectory) : [];
	const graph = new Map<string, string[]>(
		sourceFiles.map((filename) => [filename, []]),
	);
	for (const filename of [...sourceFiles, ...testFiles]) {
		checkSourceFile(
			application,
			layout,
			capabilitiesPackage,
			filename,
			graph,
			errors,
		);
	}
	errors.push(...findCycles(layout.src, sourceFiles, graph));
	return errors;
}

export type { Application };
