import fs from "node:fs";
import path from "node:path";
import {
	files,
	importPaths,
	isInsideDirectory,
} from "./architecture-exports.ts";

type TypeScript = typeof import("typescript");

export interface WorkspacePackage {
	readonly directory: string;
	readonly manifest: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Finds the workspace package under packages/ whose package.json declares `name`. */
export function findWorkspacePackage(
	repo: string,
	name: string,
): WorkspacePackage | undefined {
	const packagesDir = path.join(repo, "packages");
	if (!fs.existsSync(packagesDir)) return undefined;
	for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const directory = path.join(packagesDir, entry.name);
		const manifestFile = path.join(directory, "package.json");
		if (!fs.existsSync(manifestFile)) continue;
		const manifest: unknown = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
		if (isRecord(manifest) && manifest.name === name) {
			return { directory, manifest };
		}
	}
	return undefined;
}

function dependencyNames(manifest: Record<string, unknown>): string[] {
	return isRecord(manifest.dependencies)
		? Object.keys(manifest.dependencies)
		: [];
}

function isSymbolGlobalExpression(
	ts: TypeScript,
	node: import("typescript").Expression,
) {
	if (ts.isIdentifier(node)) return node.text === "Symbol";
	return (
		ts.isPropertyAccessExpression(node) &&
		ts.isIdentifier(node.expression) &&
		node.expression.text === "globalThis" &&
		node.name.text === "Symbol"
	);
}

function isSymbolForAccess(ts: TypeScript, node: import("typescript").Node) {
	if (ts.isPropertyAccessExpression(node)) {
		return (
			isSymbolGlobalExpression(ts, node.expression) && node.name.text === "for"
		);
	}
	return (
		ts.isElementAccessExpression(node) &&
		isSymbolGlobalExpression(ts, node.expression) &&
		ts.isStringLiteralLike(node.argumentExpression) &&
		node.argumentExpression.text === "for"
	);
}

/** Every `Symbol.for`, `Symbol["for"]` or `globalThis.Symbol.for` access in a source file. */
export function symbolForNodes(
	ts: TypeScript,
	source: import("typescript").SourceFile,
): import("typescript").Node[] {
	const matches: import("typescript").Node[] = [];
	function visit(node: import("typescript").Node) {
		if (isSymbolForAccess(ts, node)) matches.push(node);
		ts.forEachChild(node, visit);
	}
	visit(source);
	return matches;
}

export function symbolForMessage(location: string, owner: string): string {
	return `${location}: remove Symbol.for service token; ${owner} uses colocated Effect Context.Service keys`;
}

type DelegatedRole = "adapter" | "shared";

interface DelegatedPackage extends WorkspacePackage {
	readonly name: string;
	readonly role: DelegatedRole;
}

export interface DelegatedLayout {
	readonly repo: string;
	readonly applicationName: string;
	readonly applicationManifest: Record<string, unknown>;
	readonly capabilitiesPackage: string;
	readonly adapterPackages: readonly string[];
	readonly sharedAdapterPackages: readonly string[];
}

function resolveDelegatedPackages(
	layout: DelegatedLayout,
	errors: string[],
): DelegatedPackage[] {
	const declared = dependencyNames(layout.applicationManifest);
	const roles: [string, DelegatedRole][] = [
		...layout.adapterPackages.map((name): [string, DelegatedRole] => [
			name,
			"adapter",
		]),
		...layout.sharedAdapterPackages.map((name): [string, DelegatedRole] => [
			name,
			"shared",
		]),
	];
	const resolved: DelegatedPackage[] = [];
	for (const [name, role] of roles) {
		const key =
			role === "adapter" ? "adapterPackages" : "sharedAdapterPackages";
		if (!declared.includes(name)) {
			errors.push(
				`${layout.applicationName}: ${key} entry ${name} must be declared in dependencies`,
			);
		}
		const found = findWorkspacePackage(layout.repo, name);
		if (!found) {
			errors.push(
				`${layout.applicationName}: ${key} entry ${name} was not found under packages/`,
			);
			continue;
		}
		resolved.push({ ...found, name, role });
	}
	return resolved;
}

/** A workspace dependency built on the capabilities package belongs to the delegated hexagon. */
function undeclaredHexagonPackages(layout: DelegatedLayout): string[] {
	const declared = new Set([
		layout.capabilitiesPackage,
		...layout.adapterPackages,
		...layout.sharedAdapterPackages,
	]);
	return dependencyNames(layout.applicationManifest)
		.filter((name) => !declared.has(name))
		.filter((name) => {
			const found = findWorkspacePackage(layout.repo, name);
			return (
				found !== undefined &&
				dependencyNames(found.manifest).includes(layout.capabilitiesPackage)
			);
		})
		.map(
			(name) =>
				`${layout.applicationName}: workspace dependency ${name} depends on ${layout.capabilitiesPackage}; declare it in adapterPackages or sharedAdapterPackages`,
		);
}

function importedPackage(
	filename: string,
	specifier: string,
	packages: readonly DelegatedPackage[],
): DelegatedPackage | undefined {
	const target = specifier.startsWith(".")
		? path.resolve(path.dirname(filename), specifier)
		: undefined;
	return packages.find(
		(candidate) =>
			specifier === candidate.name ||
			specifier.startsWith(`${candidate.name}/`) ||
			isInsideDirectory(target, candidate.directory),
	);
}

function crossPackageImportError(
	owner: DelegatedPackage,
	target: DelegatedPackage,
	location: string,
): string | undefined {
	if (target === owner || target.role !== "adapter") return undefined;
	return owner.role === "adapter"
		? `${location}: driven adapter package ${owner.name} must not import adapter package ${target.name} directly; communicate through a declared port or an explicit sharedAdapterPackages boundary`
		: `${location}: shared adapter package ${owner.name} must not import adapter package ${target.name}; shared adapter infrastructure must not depend on driven adapters`;
}

function checkPackageSource(
	ts: TypeScript,
	repo: string,
	owner: DelegatedPackage,
	packages: readonly DelegatedPackage[],
	errors: string[],
) {
	const src = path.join(owner.directory, "src");
	if (!fs.existsSync(src)) return;
	for (const filename of files(src)) {
		const source = ts.createSourceFile(
			filename,
			fs.readFileSync(filename, "utf8"),
			ts.ScriptTarget.Latest,
			true,
		);
		const locate = (node: import("typescript").Node) =>
			`${path.relative(repo, filename)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
		for (const node of symbolForNodes(ts, source)) {
			errors.push(symbolForMessage(locate(node), owner.name));
		}
		for (const { specifier, node } of importPaths(ts, source)) {
			const target = importedPackage(filename, specifier, packages);
			const error = target
				? crossPackageImportError(owner, target, locate(node))
				: undefined;
			if (error) errors.push(error);
		}
	}
}

/**
 * Applies driven-adapter isolation and the Symbol.for rule to the adapter and
 * shared adapter packages of an application whose hexagon lives in packages.
 */
export function checkDelegatedLayout(
	ts: TypeScript,
	layout: DelegatedLayout,
): string[] {
	const errors: string[] = [];
	const packages = resolveDelegatedPackages(layout, errors);
	errors.push(...undeclaredHexagonPackages(layout));
	for (const owner of packages) {
		checkPackageSource(ts, layout.repo, owner, packages, errors);
	}
	return errors;
}
