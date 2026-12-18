import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { ArchitectureConfig } from "./config.ts";
import {
	isContractStatement,
	isServiceKeyOrTaggedErrorExpression,
	isTypeDeclaration,
} from "./contract-syntax.ts";

function relativeInside(root: string, filename: string) {
	const relative = path.relative(root, filename);
	return relative.startsWith("..") || path.isAbsolute(relative)
		? undefined
		: relative;
}

export function resolveLocalModule(specifier: string, fromFile: string) {
	return ts.resolveModuleName(
		specifier,
		fromFile,
		{ moduleResolution: ts.ModuleResolutionKind.Bundler },
		ts.sys,
	).resolvedModule?.resolvedFileName;
}

/** Where a file sits in an application's src tree, and its parsed sources. */
export class ApplicationLayout {
	readonly src: string;
	readonly capabilitiesRoot: string;
	readonly capabilityNames = new Set<string>();
	private readonly adaptersRoot: string;
	private readonly config: ArchitectureConfig;
	private readonly parsed = new Map<string, ts.SourceFile>();

	constructor(application: string, config: ArchitectureConfig) {
		this.config = config;
		this.src = path.join(application, "src");
		this.capabilitiesRoot = path.join(this.src, "capabilities");
		this.adaptersRoot = path.join(this.src, "adapters");
	}

	parse(filename: string) {
		const cached = this.parsed.get(filename);
		if (cached) return cached;
		const parsed = ts.createSourceFile(
			filename,
			fs.readFileSync(filename, "utf8"),
			ts.ScriptTarget.Latest,
			true,
		);
		this.parsed.set(filename, parsed);
		return parsed;
	}

	isSource(filename: string) {
		return filename.startsWith(`${this.src}${path.sep}`);
	}

	capability(filename: string) {
		const segment = relativeInside(this.capabilitiesRoot, filename)?.split(
			path.sep,
		)[0];
		return segment !== undefined && this.capabilityNames.has(segment)
			? segment
			: undefined;
	}

	capabilityEntry(capabilityName: string) {
		return path.join(this.capabilitiesRoot, capabilityName, "index.ts");
	}

	capabilityRelativePath(capabilityName: string, filename: string) {
		return path
			.relative(path.join(this.capabilitiesRoot, capabilityName), filename)
			.split(path.sep)
			.join("/");
	}

	isContractModule(capabilityName: string, filename: string) {
		const relative = this.capabilityRelativePath(capabilityName, filename);
		return relative === "contract.ts" || relative.startsWith("contract/");
	}

	adapterModule(filename: string) {
		const segment = relativeInside(this.adaptersRoot, filename)?.split(
			path.sep,
		)[0];
		return segment ? `adapters/${segment}` : undefined;
	}

	publicModule(filename: string) {
		const capabilityName = this.capability(filename);
		if (capabilityName) return `capabilities/${capabilityName}`;
		const relative = path
			.relative(this.src, filename)
			.split(path.sep)
			.join("/");
		return [
			...this.config.publicModules,
			...this.config.sharedAdapterModules,
		].find((module) => relative.startsWith(`${module}/`));
	}
}

type ContractLookup = (filename: string, symbolName: string) => boolean;

function importedContract(
	statement: ts.ImportDeclaration,
	symbolName: string,
	followModule: (specifier: string, name: string) => boolean,
) {
	const bindings = statement.importClause?.namedBindings;
	if (
		!ts.isStringLiteral(statement.moduleSpecifier) ||
		!bindings ||
		!ts.isNamedImports(bindings)
	) {
		return false;
	}
	const match = bindings.elements.find(
		(element) => element.name.text === symbolName,
	);
	if (!match) return false;
	if (statement.importClause?.isTypeOnly || match.isTypeOnly) return true;
	return followModule(
		statement.moduleSpecifier.text,
		(match.propertyName ?? match.name).text,
	);
}

function moduleSpecifierText(statement: ts.ExportDeclaration) {
	const specifier = statement.moduleSpecifier;
	return specifier && ts.isStringLiteral(specifier)
		? specifier.text
		: undefined;
}

function namedExport(statement: ts.ExportDeclaration, symbolName: string) {
	const clause = statement.exportClause;
	return clause && ts.isNamedExports(clause)
		? clause.elements.find((element) => element.name.text === symbolName)
		: undefined;
}

function reexportedContract(
	statement: ts.ExportDeclaration,
	symbolName: string,
	followModule: (specifier: string, name: string) => boolean,
	followLocal: (name: string) => boolean,
) {
	const specifier = moduleSpecifierText(statement);
	if (!statement.exportClause) {
		return specifier !== undefined && followModule(specifier, symbolName);
	}
	const match = namedExport(statement, symbolName);
	if (!match) return false;
	if (statement.isTypeOnly || match.isTypeOnly) return true;
	const originalName = (match.propertyName ?? match.name).text;
	if (specifier !== undefined) return followModule(specifier, originalName);
	return originalName !== symbolName && followLocal(originalName);
}

function declaresContract(statement: ts.Statement, symbolName: string) {
	if (isTypeDeclaration(statement)) return statement.name.text === symbolName;
	if (ts.isClassDeclaration(statement)) {
		return (
			statement.name?.text === symbolName && isContractStatement(statement)
		);
	}
	if (!ts.isVariableStatement(statement)) return false;
	return statement.declarationList.declarations.some(
		(declaration) =>
			ts.isIdentifier(declaration.name) &&
			declaration.name.text === symbolName &&
			isServiceKeyOrTaggedErrorExpression(declaration.initializer),
	);
}

/**
 * Whether `symbolName`, as exported from `filename`, is a public contract
 * declaration: a type, a service key or a tagged error. Imports and
 * re-exports are followed only within the same capability.
 */
export function isExportedContractSymbol(
	layout: ApplicationLayout,
	filename: string,
	symbolName: string,
	capabilityName: string,
): boolean {
	const visited = new Set<string>();
	const lookup: ContractLookup = (file, name) => {
		const key = `${file}:${name}`;
		if (visited.has(key) || !fs.existsSync(file)) return false;
		visited.add(key);
		const followModule = (specifier: string, original: string) => {
			const resolved = resolveLocalModule(specifier, file);
			return (
				resolved !== undefined &&
				layout.capability(resolved) === capabilityName &&
				lookup(resolved, original)
			);
		};
		return layout.parse(file).statements.some((statement) => {
			if (ts.isImportDeclaration(statement)) {
				return importedContract(statement, name, followModule);
			}
			if (ts.isExportDeclaration(statement)) {
				return reexportedContract(statement, name, followModule, (original) =>
					lookup(file, original),
				);
			}
			return declaresContract(statement, name);
		});
	};
	return lookup(filename, symbolName);
}
