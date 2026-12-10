#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
	checkSharedPackageImport,
	files,
	importPaths,
	isInsideDirectory,
	type SharedPackageSpec,
	validateCapabilityPackageExports,
} from "./lib/architecture-exports.ts";
import { parseArchitectureConfig } from "./lib/architecture-config.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
if (process.argv.length !== 3) {
	console.error(
		"Usage: node scripts/check-architecture.ts <apps/<application>|packages/<package>>",
	);
	process.exit(1);
}
const application = path.resolve(repo, process.argv[2]);
const applicationName = path.basename(application);
const workspaceGroup = path.relative(repo, application).split(path.sep)[0];
const isSharedPackage = workspaceGroup === "packages";
const packageJson = JSON.parse(
	fs.readFileSync(path.join(application, "package.json"), "utf8"),
);
const packageName: string = packageJson.name;
const src = path.join(application, "src");
const capabilitiesRoot = path.join(src, "capabilities");
const adaptersRoot = path.join(src, "adapters");
const require = createRequire(path.join(application, "package.json"));
const ts: typeof import("typescript") = require("typescript");
const parsedConfig = parseArchitectureConfig(
	applicationName,
	path.join(application, "quality.config.json"),
);
const config = parsedConfig.config ?? {
	publicModules: [],
	sharedAdapterModules: [],
	allowedCapabilityDependencies: {},
};
const sharedAdapterModules = new Set(config.sharedAdapterModules);
const errors: string[] = [...parsedConfig.errors];
for (const sharedAdapter of config.sharedAdapterModules) {
	if (!fs.existsSync(path.join(src, sharedAdapter, "index.ts"))) {
		errors.push(
			`${applicationName}: shared adapter module ${sharedAdapter} requires src/${sharedAdapter}/index.ts`,
		);
	}
}
const capabilityNames: Set<string> = new Set();

let capabilitiesPackageInfo: SharedPackageSpec | undefined;
if (config.capabilitiesPackage !== undefined) {
	if (isSharedPackage) {
		errors.push(
			`${applicationName}: shared capability packages must own src/capabilities directly, not set capabilitiesPackage`,
		);
	} else {
		const targetName = config.capabilitiesPackage;
		if (!packageJson.dependencies?.[targetName]) {
			errors.push(
				`${applicationName}: capabilitiesPackage ${targetName} must be declared in dependencies`,
			);
		}
		const packagesDir = path.join(repo, "packages");
		let matchedDir: string | undefined;
		let matchedPkg: Record<string, unknown> | undefined;
		if (fs.existsSync(packagesDir)) {
			for (const entry of fs.readdirSync(packagesDir, {
				withFileTypes: true,
			})) {
				if (!entry.isDirectory()) continue;
				const candidateDir = path.join(packagesDir, entry.name);
				const candidatePkgPath = path.join(candidateDir, "package.json");
				if (!fs.existsSync(candidatePkgPath)) continue;
				const candidatePkg = JSON.parse(
					fs.readFileSync(candidatePkgPath, "utf8"),
				);
				if (candidatePkg.name === targetName) {
					matchedDir = candidateDir;
					matchedPkg = candidatePkg;
					break;
				}
			}
		}
		if (!matchedDir || !matchedPkg) {
			errors.push(
				`${applicationName}: capabilitiesPackage ${targetName} was not found under packages/`,
			);
		} else {
			const expectedScript = `wallpaperdb-check-architecture packages/${path.basename(matchedDir)}`;
			const scripts = matchedPkg.scripts;
			const lintArchitecture =
				typeof scripts === "object" &&
				scripts !== null &&
				"lint:architecture" in scripts
					? scripts["lint:architecture"]
					: undefined;
			if (!fs.existsSync(path.join(matchedDir, "quality.config.json"))) {
				errors.push(
					`${applicationName}: capabilitiesPackage ${targetName} requires quality.config.json`,
				);
			}
			if (lintArchitecture !== expectedScript) {
				errors.push(
					`${applicationName}: capabilitiesPackage ${targetName} requires lint:architecture set to "${expectedScript}"`,
				);
			}
			capabilitiesPackageInfo = {
				name: targetName,
				directory: matchedDir,
				exports: matchedPkg.exports,
			};
		}
	}
}

if (!fs.existsSync(capabilitiesRoot)) {
	if (!config.capabilitiesPackage) {
		errors.push(`${applicationName}: src/capabilities is required`);
	}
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
		if (
			!fs.existsSync(path.join(capabilitiesRoot, entry.name, "contract.ts"))
		) {
			errors.push(
				`${applicationName}: capability ${entry.name} requires src/capabilities/${entry.name}/contract.ts`,
			);
		}
	}
	if (isSharedPackage) {
		errors.push(
			...validateCapabilityPackageExports(applicationName, packageJson.exports),
		);
	}
}

function capability(filename: string) {
	const relative = path.relative(capabilitiesRoot, filename);
	if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	const segment = relative.split(path.sep)[0];
	return capabilityNames.has(segment) ? segment : undefined;
}

function capabilityRelativePath(capabilityName: string, filename: string) {
	return path
		.relative(path.join(capabilitiesRoot, capabilityName), filename)
		.split(path.sep)
		.join("/");
}

function isContractModule(capabilityName: string, filename: string) {
	const relative = capabilityRelativePath(capabilityName, filename);
	return relative === "contract.ts" || relative.startsWith("contract/");
}

function adapterModule(filename: string) {
	const relative = path.relative(adaptersRoot, filename);
	if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	const segment = relative.split(path.sep)[0];
	return segment ? `adapters/${segment}` : undefined;
}

function publicModule(filename: string) {
	const relative = path.relative(src, filename).split(path.sep).join("/");
	const capabilityName = capability(filename);
	if (capabilityName) return `capabilities/${capabilityName}`;
	return (
		config.publicModules.find((module: string) =>
			relative.startsWith(`${module}/`),
		) ??
		config.sharedAdapterModules.find((module: string) =>
			relative.startsWith(`${module}/`),
		)
	);
}

function isSymbolGlobalExpression(node: import("typescript").Expression) {
	if (ts.isIdentifier(node)) return node.text === "Symbol";
	if (
		ts.isPropertyAccessExpression(node) &&
		ts.isIdentifier(node.expression) &&
		node.expression.text === "globalThis" &&
		node.name.text === "Symbol"
	) {
		return true;
	}
	return false;
}

function symbolForNodes(source: import("typescript").SourceFile) {
	const matches: import("typescript").Node[] = [];
	function visit(node: import("typescript").Node) {
		if (
			ts.isPropertyAccessExpression(node) &&
			isSymbolGlobalExpression(node.expression) &&
			node.name.text === "for"
		) {
			matches.push(node);
		} else if (
			ts.isElementAccessExpression(node) &&
			isSymbolGlobalExpression(node.expression) &&
			ts.isStringLiteralLike(node.argumentExpression) &&
			node.argumentExpression.text === "for"
		) {
			matches.push(node);
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	return matches;
}

const parsedSources = new Map<string, import("typescript").SourceFile>();
function parseSourceFile(filename: string) {
	const cached = parsedSources.get(filename);
	if (cached) return cached;
	const parsed = ts.createSourceFile(
		filename,
		fs.readFileSync(filename, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	parsedSources.set(filename, parsed);
	return parsed;
}

function hasModifier(
	node: import("typescript").Node,
	kind: import("typescript").SyntaxKind,
) {
	return (
		ts.canHaveModifiers(node) &&
		(ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false)
	);
}

function unwrapExpression(
	expression: import("typescript").Expression,
): import("typescript").Expression {
	let current = expression;
	while (true) {
		if (ts.isParenthesizedExpression(current)) {
			current = current.expression;
		} else if (
			ts.isAsExpression(current) ||
			ts.isSatisfiesExpression(current) ||
			ts.isTypeAssertionExpression(current) ||
			ts.isNonNullExpression(current)
		) {
			current = current.expression;
		} else {
			return current;
		}
	}
}

function matchesDirectFactoryHead(
	expression: import("typescript").Expression | undefined,
	objectName: string,
	propertyNames: readonly string[],
): boolean {
	if (!expression) return false;
	let current = unwrapExpression(expression);
	while (ts.isCallExpression(current) || ts.isNewExpression(current)) {
		current = unwrapExpression(current.expression);
	}
	return (
		ts.isPropertyAccessExpression(current) &&
		ts.isIdentifier(current.expression) &&
		current.expression.text === objectName &&
		propertyNames.includes(current.name.text)
	);
}

function matchesClassHeritage(
	heritageClauses:
		| import("typescript").NodeArray<import("typescript").HeritageClause>
		| undefined,
	predicate: (expr: import("typescript").Expression) => boolean,
) {
	return (
		heritageClauses?.some((clause) =>
			clause.types.some((typeNode) => predicate(typeNode.expression)),
		) ?? false
	);
}

function isServiceKeyFactory(expression: import("typescript").Expression) {
	return matchesDirectFactoryHead(expression, "Context", [
		"Service",
		"GenericTag",
		"Tag",
	]);
}

function isTaggedErrorFactory(expression: import("typescript").Expression) {
	return (
		matchesDirectFactoryHead(expression, "Data", ["TaggedError"]) ||
		matchesDirectFactoryHead(expression, "Schema", ["TaggedError"])
	);
}

function matchesContractExpression(
	expression: import("typescript").Expression | undefined,
	factoryPredicate: (expr: import("typescript").Expression) => boolean,
): boolean {
	if (!expression) return false;
	const unwrapped = unwrapExpression(expression);
	if (ts.isClassExpression(unwrapped)) {
		return matchesClassHeritage(unwrapped.heritageClauses, factoryPredicate);
	}
	return factoryPredicate(unwrapped);
}

function matchesContractStatement(
	statement: import("typescript").Statement,
	factoryPredicate: (expr: import("typescript").Expression) => boolean,
): boolean {
	if (ts.isClassDeclaration(statement)) {
		return matchesClassHeritage(statement.heritageClauses, factoryPredicate);
	}
	if (ts.isVariableStatement(statement)) {
		return statement.declarationList.declarations.some((declaration) =>
			matchesContractExpression(declaration.initializer, factoryPredicate),
		);
	}
	return false;
}

function isServiceKeyOrTaggedErrorExpression(
	expression: import("typescript").Expression | undefined,
) {
	return (
		matchesContractExpression(expression, isServiceKeyFactory) ||
		matchesContractExpression(expression, isTaggedErrorFactory)
	);
}

function isServiceKeyStatement(statement: import("typescript").Statement) {
	return matchesContractStatement(statement, isServiceKeyFactory);
}

function isContractStatement(statement: import("typescript").Statement) {
	if (
		ts.isInterfaceDeclaration(statement) ||
		ts.isTypeAliasDeclaration(statement) ||
		ts.isEnumDeclaration(statement)
	) {
		return true;
	}
	return (
		matchesContractStatement(statement, isServiceKeyFactory) ||
		matchesContractStatement(statement, isTaggedErrorFactory)
	);
}

function declaredServiceKeyNames(statement: import("typescript").Statement) {
	const names: string[] = [];
	if (
		ts.isClassDeclaration(statement) &&
		statement.name &&
		matchesClassHeritage(statement.heritageClauses, isServiceKeyFactory)
	) {
		names.push(statement.name.text);
	} else if (ts.isVariableStatement(statement)) {
		for (const declaration of statement.declarationList.declarations) {
			if (
				ts.isIdentifier(declaration.name) &&
				matchesContractExpression(declaration.initializer, isServiceKeyFactory)
			) {
				names.push(declaration.name.text);
			}
		}
	}
	return names;
}

function resolveLocalModule(specifier: string, fromFile: string) {
	return ts.resolveModuleName(
		specifier,
		fromFile,
		{ moduleResolution: ts.ModuleResolutionKind.Bundler },
		ts.sys,
	).resolvedModule?.resolvedFileName;
}

function isExportedContractSymbol(
	filename: string,
	symbolName: string,
	capabilityName: string,
	visited = new Set<string>(),
): boolean {
	const key = `${filename}:${symbolName}`;
	if (visited.has(key) || !fs.existsSync(filename)) return false;
	visited.add(key);
	const source = parseSourceFile(filename);
	for (const statement of source.statements) {
		if (
			(ts.isInterfaceDeclaration(statement) ||
				ts.isTypeAliasDeclaration(statement) ||
				ts.isEnumDeclaration(statement)) &&
			statement.name.text === symbolName
		) {
			return true;
		}
		if (
			ts.isClassDeclaration(statement) &&
			statement.name?.text === symbolName &&
			isContractStatement(statement)
		) {
			return true;
		}
		if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				if (
					ts.isIdentifier(declaration.name) &&
					declaration.name.text === symbolName &&
					isServiceKeyOrTaggedErrorExpression(declaration.initializer)
				) {
					return true;
				}
			}
		}
		if (
			ts.isImportDeclaration(statement) &&
			ts.isStringLiteral(statement.moduleSpecifier) &&
			statement.importClause?.namedBindings &&
			ts.isNamedImports(statement.importClause.namedBindings)
		) {
			const match = statement.importClause.namedBindings.elements.find(
				(element) => element.name.text === symbolName,
			);
			if (!match) continue;
			if (statement.importClause.isTypeOnly || match.isTypeOnly) return true;
			const resolved = resolveLocalModule(
				statement.moduleSpecifier.text,
				filename,
			);
			if (resolved && capability(resolved) === capabilityName) {
				const originalName = (match.propertyName ?? match.name).text;
				if (
					isExportedContractSymbol(
						resolved,
						originalName,
						capabilityName,
						visited,
					)
				) {
					return true;
				}
			}
		}
		if (ts.isExportDeclaration(statement)) {
			if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
				const match = statement.exportClause.elements.find(
					(element) => element.name.text === symbolName,
				);
				if (!match) continue;
				if (statement.isTypeOnly || match.isTypeOnly) return true;
				const originalName = (match.propertyName ?? match.name).text;
				if (
					statement.moduleSpecifier &&
					ts.isStringLiteral(statement.moduleSpecifier)
				) {
					const resolved = resolveLocalModule(
						statement.moduleSpecifier.text,
						filename,
					);
					if (
						resolved &&
						capability(resolved) === capabilityName &&
						isExportedContractSymbol(
							resolved,
							originalName,
							capabilityName,
							visited,
						)
					) {
						return true;
					}
				} else if (
					originalName !== symbolName &&
					isExportedContractSymbol(
						filename,
						originalName,
						capabilityName,
						visited,
					)
				) {
					return true;
				}
			} else if (
				!statement.exportClause &&
				statement.moduleSpecifier &&
				ts.isStringLiteral(statement.moduleSpecifier)
			) {
				const resolved = resolveLocalModule(
					statement.moduleSpecifier.text,
					filename,
				);
				if (
					resolved &&
					capability(resolved) === capabilityName &&
					isExportedContractSymbol(
						resolved,
						symbolName,
						capabilityName,
						visited,
					)
				) {
					return true;
				}
			}
		}
	}
	return false;
}

const sourceFiles = files(src);
const testDir = path.join(application, "test");
const testFiles = fs.existsSync(testDir) ? files(testDir) : [];
const graph: Map<string, string[]> = new Map(
	sourceFiles.map((filename: string) => [filename, []]),
);
for (const filename of [...sourceFiles, ...testFiles]) {
	const source = parseSourceFile(filename);
	if (filename.startsWith(`${src}${path.sep}`)) {
		for (const node of symbolForNodes(source)) {
			const line =
				source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
			const location = `${path.relative(repo, filename)}:${line}`;
			errors.push(
				`${location}: remove Symbol.for service token; ${applicationName} uses colocated Effect Context.Service keys`,
			);
		}
	}
	const owner = capability(filename);
	for (const { specifier, node } of importPaths(ts, source)) {
		const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
		const location = `${path.relative(repo, filename)}:${line}`;
		const resolved = resolveLocalModule(specifier, filename);
		if (specifier === "tsyringe" || specifier === "reflect-metadata")
			errors.push(
				`${location}: ${applicationName} uses Effect service layers; remove ${specifier}`,
			);
		if (capabilitiesPackageInfo) {
			const violation = checkSharedPackageImport(
				filename,
				specifier,
				capabilitiesPackageInfo,
				location,
				"application",
			);
			if (violation) errors.push(violation);
		}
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
		const fromAdapter = adapterModule(filename);
		const toAdapter = adapterModule(resolved);
		if (
			fromAdapter &&
			toAdapter &&
			fromAdapter !== toAdapter &&
			!sharedAdapterModules.has(toAdapter)
		) {
			errors.push(
				`${location}: driven adapter ${fromAdapter} must not import ${toAdapter} directly; communicate through a declared port or an explicit sharedAdapterModules boundary`,
			);
		}
		const target = capability(resolved);
		if (owner && !target)
			errors.push(
				`${location}: ${owner} must not depend on ${path.relative(src, resolved)}`,
			);
		if (
			owner &&
			target === owner &&
			isContractModule(owner, filename) &&
			!isContractModule(owner, resolved)
		) {
			const relFromCap = capabilityRelativePath(owner, resolved);
			errors.push(
				`${location}: capability contract module must not depend on implementation file ${relFromCap}`,
			);
		}
		if (
			owner &&
			filename === path.join(capabilitiesRoot, owner, "index.ts") &&
			ts.isExportDeclaration(node)
		) {
			const exports =
				node.exportClause && ts.isNamedExports(node.exportClause)
					? node.exportClause.elements
					: [];
			if (
				exports.length > 0 &&
				target === owner &&
				!isContractModule(owner, resolved)
			) {
				const relFromCap = capabilityRelativePath(owner, resolved);
				for (const element of exports) {
					const exportedName = element.name.text;
					const originalName = (element.propertyName ?? element.name).text;
					if (
						node.isTypeOnly ||
						element.isTypeOnly ||
						isExportedContractSymbol(resolved, originalName, owner)
					) {
						errors.push(
							`${location}: capability public contract declaration ${exportedName} must reside in contract.ts rather than ${relFromCap}`,
						);
					}
				}
			}
		}
	}
	if (owner && filename === path.join(capabilitiesRoot, owner, "index.ts")) {
		for (const statement of source.statements) {
			if (ts.isEmptyStatement(statement)) continue;
			const line =
				source.getLineAndCharacterOfPosition(statement.getStart()).line + 1;
			if (ts.isExportDeclaration(statement)) {
				if (!statement.moduleSpecifier) {
					errors.push(
						`${path.relative(repo, filename)}:${line}: capability entry point must use direct named re-exports (export { ... } from '...')`,
					);
				} else if (
					!statement.exportClause ||
					!ts.isNamedExports(statement.exportClause) ||
					statement.exportClause.elements.length === 0
				) {
					errors.push(
						`${path.relative(repo, filename)}:${line}: capability entry point must use explicit named exports`,
					);
				}
				continue;
			}
			if (ts.isImportDeclaration(statement)) {
				errors.push(
					`${path.relative(repo, filename)}:${line}: capability entry point must use direct named re-exports rather than import statements`,
				);
				continue;
			}
			if (isContractStatement(statement)) {
				errors.push(
					`${path.relative(repo, filename)}:${line}: capability entry point must re-export public contract declarations from contract.ts rather than declaring them inline`,
				);
			} else {
				errors.push(
					`${path.relative(repo, filename)}:${line}: capability entry point must declare the contract, not implement behavior`,
				);
			}
		}
	} else if (owner && !isContractModule(owner, filename)) {
		const relFromCap = capabilityRelativePath(owner, filename);
		const localServiceKeys = new Set<string>();
		for (const statement of source.statements) {
			if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
				if (isServiceKeyStatement(statement)) {
					const line =
						source.getLineAndCharacterOfPosition(statement.getStart()).line + 1;
					errors.push(
						`${path.relative(repo, filename)}:${line}: capability service key must reside in contract.ts rather than ${relFromCap}`,
					);
				}
			} else {
				for (const name of declaredServiceKeyNames(statement)) {
					localServiceKeys.add(name);
				}
			}
		}
		for (const statement of source.statements) {
			if (
				!ts.isExportDeclaration(statement) ||
				statement.moduleSpecifier ||
				!statement.exportClause ||
				!ts.isNamedExports(statement.exportClause)
			) {
				continue;
			}
			for (const element of statement.exportClause.elements) {
				const originalName = (element.propertyName ?? element.name).text;
				if (localServiceKeys.has(originalName)) {
					const line =
						source.getLineAndCharacterOfPosition(statement.getStart()).line + 1;
					errors.push(
						`${path.relative(repo, filename)}:${line}: capability service key must reside in contract.ts rather than ${relFromCap}`,
					);
				}
			}
		}
	}
}

// Package exports cannot prevent relative imports that bypass a deployable application.
// Verify maintained code in other workspaces does not reach into this deployable application.
// Cross-workspace checks for shared capability packages run in scripts/check-architecture-workspaces.ts
// so package-level lint:architecture remains cache-isolated.
if (!isSharedPackage) {
	for (const group of ["apps", "packages"]) {
		const groupDir = path.join(repo, group);
		if (!fs.existsSync(groupDir)) continue;
		for (const entry of fs.readdirSync(groupDir, {
			withFileTypes: true,
		})) {
			if (!entry.isDirectory()) continue;
			const workspace = path.join(groupDir, entry.name);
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
					for (const { specifier } of importPaths(ts, source)) {
						const target = specifier.startsWith(".")
							? path.resolve(path.dirname(filename), specifier)
							: undefined;
						if (
							specifier === packageName ||
							specifier.startsWith(`${packageName}/`) ||
							isInsideDirectory(target, application)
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
