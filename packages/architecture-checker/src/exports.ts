import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

export interface SharedPackageSpec {
	name: string;
	directory: string;
	exports: unknown;
}

const capabilityEntryPattern =
	/^(?:dist\/)?src\/capabilities\/[^/]+\/index\.(?:ts|js)$/;

export function files(directory: string): string[] {
	return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const filename = path.join(directory, entry.name);
		return entry.isDirectory()
			? files(filename)
			: /\.m?ts$/.test(filename)
				? [filename]
				: [];
	});
}

export function importPaths(
	source: ts.SourceFile,
): { specifier: string; node: ts.Node }[] {
	const imports: { specifier: string; node: ts.Node }[] = [];
	function visit(node: ts.Node) {
		if (
			(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier &&
			ts.isStringLiteral(node.moduleSpecifier)
		) {
			imports.push({ specifier: node.moduleSpecifier.text, node });
		}
		if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteral(node.arguments[0])
		) {
			imports.push({ specifier: node.arguments[0].text, node });
		}
		if (
			ts.isImportTypeNode(node) &&
			ts.isLiteralTypeNode(node.argument) &&
			ts.isStringLiteral(node.argument.literal)
		) {
			imports.push({ specifier: node.argument.literal.text, node });
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	return imports;
}

export function isInsideDirectory(
	target: string | undefined,
	directory: string,
): boolean {
	if (!target) return false;
	const resolvedDir = path.resolve(directory);
	const resolvedTarget = path.resolve(target);
	return (
		resolvedTarget === resolvedDir ||
		resolvedTarget.startsWith(`${resolvedDir}${path.sep}`)
	);
}

function hasAllowedExportTarget(value: unknown): boolean {
	if (typeof value === "string") return value.length > 0;
	if (Array.isArray(value)) {
		return value.some((item) => hasAllowedExportTarget(item));
	}
	if (value && typeof value === "object") {
		return Object.values(value).some((entry) => hasAllowedExportTarget(entry));
	}
	return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDeclaredPackageExport(
	exportsField: unknown,
	pkgName: string,
	specifier: string,
): boolean {
	const subpath =
		specifier === pkgName ? "." : `./${specifier.slice(pkgName.length + 1)}`;
	if (typeof exportsField === "string") {
		return subpath === "." && exportsField.length > 0;
	}
	if (!isRecord(exportsField)) return false;
	// Without subpath keys, the whole object holds the conditions of ".".
	if (!Object.keys(exportsField).some((key) => key.startsWith("."))) {
		return subpath === "." && hasAllowedExportTarget(exportsField);
	}
	return (
		Object.hasOwn(exportsField, subpath) &&
		hasAllowedExportTarget(exportsField[subpath])
	);
}

function targetsCapabilities(normalized: string): boolean {
	return (
		normalized === "src/capabilities" ||
		normalized.startsWith("src/capabilities/") ||
		normalized === "dist/src/capabilities" ||
		normalized.startsWith("dist/src/capabilities/")
	);
}

function wildcardCanReachCapabilities(normalized: string): boolean {
	if (!normalized.includes("*")) return false;
	const prefix = normalized.slice(0, normalized.indexOf("*"));
	return (
		targetsCapabilities(normalized) ||
		"src/capabilities/".startsWith(prefix) ||
		"dist/src/capabilities/".startsWith(prefix)
	);
}

function exportTargetError(
	applicationName: string,
	exportKey: string,
	value: string,
) {
	const normalized = path.posix
		.normalize(value.replace(/\\/g, "/"))
		.replace(/^\.\//, "");
	if (
		(value.includes("*") || exportKey.includes("*")) &&
		(targetsCapabilities(normalized) ||
			wildcardCanReachCapabilities(normalized))
	) {
		return `${applicationName}: package.json export "${exportKey}" must not use wildcards targeting capabilities (${value})`;
	}
	return targetsCapabilities(normalized) &&
		!capabilityEntryPattern.test(normalized)
		? `${applicationName}: package.json export "${exportKey}" must target capabilities/<name>/index.ts or capabilities/<name>/index.js (${value})`
		: undefined;
}

/** Export targets, each with the subpath key that exposes it. */
function exportTargets(
	value: unknown,
	exportKey: string,
): { exportKey: string; target: string }[] {
	if (typeof value === "string") return [{ exportKey, target: value }];
	if (Array.isArray(value)) {
		return value.flatMap((item) => exportTargets(item, exportKey));
	}
	if (!isRecord(value)) return [];
	const entries = Object.entries(value);
	const isSubpathMap = entries.some(([key]) => key.startsWith("."));
	return entries.flatMap(([key, nested]) =>
		exportTargets(nested, isSubpathMap ? key : exportKey),
	);
}

export function validateCapabilityPackageExports(
	applicationName: string,
	exportsField: unknown,
): string[] {
	return exportTargets(exportsField, ".").flatMap(({ exportKey, target }) => {
		const error = exportTargetError(applicationName, exportKey, target);
		return error ? [error] : [];
	});
}

export function checkSharedPackageImport(
	filename: string,
	specifier: string,
	pkg: SharedPackageSpec,
	location: string,
	context: "application" | "workspace",
): string | undefined {
	const target = specifier.startsWith(".")
		? path.resolve(path.dirname(filename), specifier)
		: undefined;
	if (isInsideDirectory(target, pkg.directory)) {
		return context === "workspace"
			? `${location}: another workspace must import ${pkg.name} through its declared package exports, not relative paths`
			: `${location}: import ${pkg.name} through its declared package exports, not relative paths`;
	}
	if (
		(specifier === pkg.name || specifier.startsWith(`${pkg.name}/`)) &&
		!isDeclaredPackageExport(pkg.exports, pkg.name, specifier)
	) {
		return `${location}: import ${pkg.name} through its declared package exports (undeclared subpath ${specifier})`;
	}
	return undefined;
}
