import path from "node:path";
import ts from "typescript";
import type { Application } from "./application.ts";
import {
	declaredServiceKeyNames,
	hasExportModifier,
	isContractStatement,
	isServiceKeyStatement,
	locallyExportedNames,
} from "./contract-syntax.ts";
import { type ApplicationLayout, isExportedContractSymbol } from "./layout.ts";

export interface ImportSite {
	readonly filename: string;
	readonly specifier: string;
	readonly node: ts.Node;
	/** Capability owning the importing file. */
	readonly owner: string | undefined;
	readonly location: string;
	readonly resolved: string | undefined;
}

type Locate = (node: ts.Node) => string;

function externalImportErrors(application: Application, site: ImportSite) {
	const { specifier, owner, location } = site;
	const errors: string[] = [];
	if (specifier === "tsyringe" || specifier === "reflect-metadata") {
		errors.push(
			`${location}: ${application.name} uses Effect service layers; remove ${specifier}`,
		);
	}
	if (
		owner &&
		!specifier.startsWith(".") &&
		specifier !== "effect" &&
		!application.config.allowedCapabilityDependencies[owner]?.includes(
			specifier,
		)
	) {
		errors.push(
			`${location}: ${owner} depends on external technology ${specifier}`,
		);
	}
	return errors;
}

function entryPointError(
	layout: ApplicationLayout,
	site: ImportSite,
	resolved: string,
) {
	const module = layout.publicModule(resolved);
	return module &&
		module !== layout.publicModule(site.filename) &&
		resolved !== path.join(layout.src, module, "index.ts")
		? `${site.location}: import ${module} through its index.ts entry point`
		: undefined;
}

function adapterIsolationError(
	application: Application,
	layout: ApplicationLayout,
	site: ImportSite,
	resolved: string,
) {
	const fromAdapter = layout.adapterModule(site.filename);
	const toAdapter = layout.adapterModule(resolved);
	return fromAdapter &&
		toAdapter &&
		fromAdapter !== toAdapter &&
		!application.config.sharedAdapterModules.includes(toAdapter)
		? `${site.location}: driven adapter ${fromAdapter} must not import ${toAdapter} directly; communicate through a declared port or an explicit sharedAdapterModules boundary`
		: undefined;
}

function capabilityDependencyErrors(
	layout: ApplicationLayout,
	site: ImportSite,
	owner: string,
	resolved: string,
) {
	const target = layout.capability(resolved);
	if (!target) {
		return [
			`${site.location}: ${owner} must not depend on ${path.relative(layout.src, resolved)}`,
		];
	}
	if (target !== owner || layout.isContractModule(owner, resolved)) return [];
	const relative = layout.capabilityRelativePath(owner, resolved);
	const errors: string[] = [];
	if (layout.isContractModule(owner, site.filename)) {
		errors.push(
			`${site.location}: capability contract module must not depend on implementation file ${relative}`,
		);
	}
	if (
		site.filename === layout.capabilityEntry(owner) &&
		ts.isExportDeclaration(site.node)
	) {
		errors.push(
			...misplacedContractExports(layout, site.node, owner, resolved).map(
				(name) =>
					`${site.location}: capability public contract declaration ${name} must reside in the contract module (contract.ts or contract/) rather than ${relative}`,
			),
		);
	}
	return errors;
}

function misplacedContractExports(
	layout: ApplicationLayout,
	declaration: ts.ExportDeclaration,
	owner: string,
	resolved: string,
) {
	const elements =
		declaration.exportClause && ts.isNamedExports(declaration.exportClause)
			? declaration.exportClause.elements
			: [];
	return elements
		.filter(
			(element) =>
				declaration.isTypeOnly ||
				element.isTypeOnly ||
				isExportedContractSymbol(
					layout,
					resolved,
					(element.propertyName ?? element.name).text,
					owner,
				),
		)
		.map((element) => element.name.text);
}

/** Rules for one import of a source or test file of the application. */
export function checkImport(
	application: Application,
	layout: ApplicationLayout,
	site: ImportSite,
): string[] {
	const errors = externalImportErrors(application, site);
	const { resolved, owner } = site;
	if (!resolved || !layout.isSource(resolved)) return errors;
	for (const error of [
		entryPointError(layout, site, resolved),
		adapterIsolationError(application, layout, site, resolved),
	]) {
		if (error) errors.push(error);
	}
	if (owner) {
		errors.push(...capabilityDependencyErrors(layout, site, owner, resolved));
	}
	return errors;
}

function entryPointStatementError(statement: ts.Statement) {
	if (ts.isExportDeclaration(statement)) {
		if (!statement.moduleSpecifier) {
			return "capability entry point must use direct named re-exports (export { ... } from '...')";
		}
		return !statement.exportClause ||
			!ts.isNamedExports(statement.exportClause) ||
			statement.exportClause.elements.length === 0
			? "capability entry point must use explicit named exports"
			: undefined;
	}
	if (ts.isImportDeclaration(statement)) {
		return "capability entry point must use direct named re-exports rather than import statements";
	}
	return isContractStatement(statement)
		? "capability entry point must re-export public contract declarations from the contract module rather than declaring them inline"
		: "capability entry point must declare the contract, not implement behavior";
}

/** A capability's index.ts may only re-export by name. */
export function checkEntryPoint(
	source: ts.SourceFile,
	locate: Locate,
): string[] {
	return source.statements.flatMap((statement) => {
		if (ts.isEmptyStatement(statement)) return [];
		const error = entryPointStatementError(statement);
		return error ? [`${locate(statement)}: ${error}`] : [];
	});
}

/** Service keys belong in the capability's contract module. */
export function checkServiceKeyPlacement(
	relativeFromCapability: string,
	source: ts.SourceFile,
	locate: Locate,
): string[] {
	const message = (statement: ts.Statement) =>
		`${locate(statement)}: capability service key must reside in the contract module (contract.ts or contract/) rather than ${relativeFromCapability}`;
	const errors: string[] = [];
	const localServiceKeys = new Set<string>();
	for (const statement of source.statements) {
		if (!hasExportModifier(statement)) {
			for (const name of declaredServiceKeyNames(statement)) {
				localServiceKeys.add(name);
			}
		} else if (isServiceKeyStatement(statement)) {
			errors.push(message(statement));
		}
	}
	for (const statement of source.statements) {
		for (const name of locallyExportedNames(statement)) {
			if (localServiceKeys.has(name)) errors.push(message(statement));
		}
	}
	return errors;
}
