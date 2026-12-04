#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
if (process.argv.length !== 3) {
	console.error("Usage: node scripts/check-architecture.ts apps/<application>");
	process.exit(1);
}
const application = path.resolve(repo, process.argv[2]);
const applicationName = path.basename(application);
const packageName = JSON.parse(
	fs.readFileSync(path.join(application, "package.json"), "utf8"),
).name;
const src = path.join(application, "src");
const capabilitiesRoot = path.join(src, "capabilities");
const require = createRequire(path.join(application, "package.json"));
const ts: typeof import("typescript") = require("typescript");
const config = JSON.parse(
	fs.readFileSync(path.join(application, "quality.config.json"), "utf8"),
);
const errors = [];
const capabilityNames: Set<string> = new Set();
if (!fs.existsSync(capabilitiesRoot)) {
	errors.push(`${applicationName}: src/capabilities is required`);
} else {
	for (const entry of fs.readdirSync(capabilitiesRoot, {
		withFileTypes: true,
	})) {
		if (!entry.isDirectory()) {
			errors.push(
				`${applicationName}: src/capabilities/${entry.name} must belong to a capability directory`,
			);
			continue;
		}
		capabilityNames.add(entry.name);
		if (!fs.existsSync(path.join(capabilitiesRoot, entry.name, "index.ts"))) {
			errors.push(
				`${applicationName}: capability ${entry.name} requires src/capabilities/${entry.name}/index.ts`,
			);
		}
	}
}
if (config.capabilities !== undefined)
	errors.push(
		`${applicationName}: remove the capabilities list; src/capabilities defines capability ownership`,
	);

function files(directory: string): string[] {
	return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const filename = path.join(directory, entry.name);
		return entry.isDirectory()
			? files(filename)
			: /\.m?ts$/.test(filename)
				? [filename]
				: [];
	});
}

function capability(filename: string) {
	const relative = path.relative(capabilitiesRoot, filename);
	if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	const segment = relative.split(path.sep)[0];
	return capabilityNames.has(segment) ? segment : undefined;
}

function publicModule(filename: string) {
	const relative = path.relative(src, filename).split(path.sep).join("/");
	const capabilityName = capability(filename);
	if (capabilityName) return `capabilities/${capabilityName}`;
	return config.publicModules.find((module: string) =>
		relative.startsWith(`${module}/`),
	);
}

function importPaths(source: import("typescript").SourceFile) {
	const imports: { specifier: string; node: import("typescript").Node }[] = [];
	function visit(node: import("typescript").Node) {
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
		ts.forEachChild(node, visit);
	}
	visit(source);
	return imports;
}

function runtimeReferences(source: import("typescript").SourceFile) {
	const namespaces = new Set<string>();
	const bindings = new Map<string, string>();
	for (const statement of source.statements) {
		if (
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier) ||
			statement.moduleSpecifier.text !== "effect" ||
			statement.importClause?.isTypeOnly
		)
			continue;
		const imports = statement.importClause?.namedBindings;
		if (!imports) continue;
		if (ts.isNamespaceImport(imports)) namespaces.add(imports.name.text);
		else
			for (const binding of imports.elements)
				if (!binding.isTypeOnly)
					bindings.set(
						binding.name.text,
						(binding.propertyName ?? binding.name).text,
					);
	}

	const references: import("typescript").Node[] = [];
	function visit(node: import("typescript").Node) {
		if (
			ts.isPropertyAccessExpression(node) ||
			ts.isElementAccessExpression(node)
		) {
			const target = node.expression;
			const module = ts.isIdentifier(target)
				? bindings.get(target.text)
				: ts.isPropertyAccessExpression(target) &&
						ts.isIdentifier(target.expression) &&
						namespaces.has(target.expression.text)
					? target.name.text
					: undefined;
			const member = ts.isPropertyAccessExpression(node)
				? node.name.text
				: ts.isStringLiteral(node.argumentExpression)
					? node.argumentExpression.text
					: "";
			if (
				(module === "ManagedRuntime" && member === "make") ||
				(module === "Effect" &&
					/^run(?:Fork|Callback|Promise(?:Exit)?|Sync(?:Exit)?)(?:With)?$/.test(
						member,
					))
			)
				references.push(node);
		}
		ts.forEachChild(node, visit);
	}
	if (bindings.size || namespaces.size) visit(source);
	return references;
}

const sourceFiles = files(src);
const graph: Map<string, string[]> = new Map(
	sourceFiles.map((filename: string) => [filename, []]),
);
for (const filename of [
	...sourceFiles,
	...files(path.join(application, "test")),
]) {
	const source = ts.createSourceFile(
		filename,
		fs.readFileSync(filename, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	const owner = capability(filename);
	const isCapabilityEntry =
		owner && filename === path.join(capabilitiesRoot, owner, "index.ts");
	if (owner) {
		for (const node of runtimeReferences(source)) {
			const line =
				source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
			errors.push(
				`${path.relative(repo, filename)}:${line}: capabilities cannot run or construct Effect runtimes; declare effects for the caller to run`,
			);
		}
	}
	for (const { specifier, node } of importPaths(source)) {
		const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
		const location = `${path.relative(repo, filename)}:${line}`;
		if (
			isCapabilityEntry &&
			ts.isExportDeclaration(node) &&
			(!node.exportClause ||
				!ts.isNamedExports(node.exportClause) ||
				node.exportClause.elements.length === 0)
		) {
			errors.push(
				`${location}: capability entry point must use explicit named exports`,
			);
		}
		const resolved = ts.resolveModuleName(
			specifier,
			filename,
			{ moduleResolution: ts.ModuleResolutionKind.Bundler },
			ts.sys,
		).resolvedModule?.resolvedFileName;
		if (specifier === "tsyringe" || specifier === "reflect-metadata")
			errors.push(
				`${location}: ${applicationName} uses Effect service layers; remove ${specifier}`,
			);
		if (
			owner &&
			!specifier.startsWith(".") &&
			specifier !== "effect" &&
			!config.allowedCapabilityDependencies?.[owner]?.includes(specifier)
		)
			errors.push(
				`${location}: ${owner} depends on external technology ${specifier}`,
			);
		if (!resolved?.startsWith(`${src}${path.sep}`)) continue;
		graph.get(filename)?.push(resolved);
		const module = publicModule(resolved);
		if (
			module &&
			module !== publicModule(filename) &&
			resolved !== path.join(src, module, "index.ts")
		)
			errors.push(
				`${location}: import ${module} through its index.ts entry point`,
			);
		const target = capability(resolved);
		if (owner && !target)
			errors.push(
				`${location}: ${owner} must not depend on ${path.relative(src, resolved)}`,
			);
	}
	if (isCapabilityEntry) {
		for (const statement of source.statements) {
			if (
				ts.isFunctionDeclaration(statement) ||
				(ts.isVariableStatement(statement) &&
					statement.declarationList.declarations.some(
						(declaration: import("typescript").VariableDeclaration) =>
							/\b(?:Effect\.gen|Layer\.(?:effect|succeed|scoped))\b/.test(
								declaration.initializer?.getText(source) ?? "",
							),
					))
			) {
				const line =
					source.getLineAndCharacterOfPosition(statement.getStart()).line + 1;
				errors.push(
					`${path.relative(repo, filename)}:${line}: capability entry point must declare the contract, not implement behavior`,
				);
			}
		}
	}
}

// Package exports cannot prevent relative imports that bypass the application package.
// Verify maintained code in other workspaces does not reach into this deployable application.
for (const group of ["apps", "packages"]) {
	for (const entry of fs.readdirSync(path.join(repo, group), {
		withFileTypes: true,
	})) {
		if (!entry.isDirectory()) continue;
		const workspace = path.join(repo, group, entry.name);
		if (workspace === application) continue;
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
				for (const { specifier } of importPaths(source)) {
					const target = specifier.startsWith(".")
						? path.resolve(path.dirname(filename), specifier)
						: undefined;
					if (
						specifier === packageName ||
						specifier.startsWith(`${packageName}/`) ||
						target?.startsWith(`${application}${path.sep}`)
					) {
						errors.push(
							`${path.relative(repo, filename)}: another workspace must communicate with the ${applicationName} through its external contracts`,
						);
					}
				}
			}
		}
	}
}

const visited = new Set();
const active = new Set();
function visit(filename: string, trail: string[] = []) {
	if (active.has(filename)) {
		errors.push(
			`Dependency cycle: ${[...trail, filename].map((item) => path.relative(src, item)).join(" -> ")}`,
		);
		return;
	}
	if (visited.has(filename)) return;
	active.add(filename);
	for (const dependency of graph.get(filename) ?? [])
		visit(dependency, [...trail, filename]);
	active.delete(filename);
	visited.add(filename);
}
for (const filename of sourceFiles) visit(filename);

if (errors.length > 0) {
	console.error(errors.join("\n"));
	process.exitCode = 1;
} else {
	console.log(
		`${applicationName} architecture: ${sourceFiles.length} source files, public capability entries, inward dependencies and acyclicity verified.`,
	);
}
