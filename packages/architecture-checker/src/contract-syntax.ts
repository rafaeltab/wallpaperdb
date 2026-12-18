import ts from "typescript";

type FactoryPredicate = (expression: ts.Expression) => boolean;

export function hasExportModifier(node: ts.Node) {
	return (
		ts.canHaveModifiers(node) &&
		(ts
			.getModifiers(node)
			?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ??
			false)
	);
}

function isTransparentWrapper(
	expression: ts.Expression,
): expression is
	| ts.ParenthesizedExpression
	| ts.AsExpression
	| ts.SatisfiesExpression
	| ts.TypeAssertion
	| ts.NonNullExpression {
	return (
		ts.isParenthesizedExpression(expression) ||
		ts.isAsExpression(expression) ||
		ts.isSatisfiesExpression(expression) ||
		ts.isTypeAssertionExpression(expression) ||
		ts.isNonNullExpression(expression)
	);
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
	let current = expression;
	while (isTransparentWrapper(current)) current = current.expression;
	return current;
}

function matchesDirectFactoryHead(
	expression: ts.Expression,
	objectName: string,
	propertyNames: readonly string[],
): boolean {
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
	heritageClauses: ts.NodeArray<ts.HeritageClause> | undefined,
	predicate: FactoryPredicate,
) {
	return (
		heritageClauses?.some((clause) =>
			clause.types.some((typeNode) => predicate(typeNode.expression)),
		) ?? false
	);
}

function isServiceKeyFactory(expression: ts.Expression) {
	return matchesDirectFactoryHead(expression, "Context", [
		"Service",
		"GenericTag",
		"Tag",
	]);
}

function isTaggedErrorFactory(expression: ts.Expression) {
	return (
		matchesDirectFactoryHead(expression, "Data", ["TaggedError"]) ||
		matchesDirectFactoryHead(expression, "Schema", ["TaggedError"])
	);
}

function matchesContractExpression(
	expression: ts.Expression | undefined,
	factoryPredicate: FactoryPredicate,
): boolean {
	if (!expression) return false;
	const unwrapped = unwrapExpression(expression);
	if (ts.isClassExpression(unwrapped)) {
		return matchesClassHeritage(unwrapped.heritageClauses, factoryPredicate);
	}
	return factoryPredicate(unwrapped);
}

function matchesContractStatement(
	statement: ts.Statement,
	factoryPredicate: FactoryPredicate,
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

export function isServiceKeyOrTaggedErrorExpression(
	expression: ts.Expression | undefined,
) {
	return (
		matchesContractExpression(expression, isServiceKeyFactory) ||
		matchesContractExpression(expression, isTaggedErrorFactory)
	);
}

export function isServiceKeyStatement(statement: ts.Statement) {
	return matchesContractStatement(statement, isServiceKeyFactory);
}

export function isTypeDeclaration(
	statement: ts.Statement,
): statement is
	| ts.InterfaceDeclaration
	| ts.TypeAliasDeclaration
	| ts.EnumDeclaration {
	return (
		ts.isInterfaceDeclaration(statement) ||
		ts.isTypeAliasDeclaration(statement) ||
		ts.isEnumDeclaration(statement)
	);
}

export function isContractStatement(statement: ts.Statement) {
	return (
		isTypeDeclaration(statement) ||
		matchesContractStatement(statement, isServiceKeyFactory) ||
		matchesContractStatement(statement, isTaggedErrorFactory)
	);
}

export function declaredServiceKeyNames(statement: ts.Statement) {
	if (ts.isClassDeclaration(statement)) {
		return statement.name &&
			matchesClassHeritage(statement.heritageClauses, isServiceKeyFactory)
			? [statement.name.text]
			: [];
	}
	if (!ts.isVariableStatement(statement)) return [];
	return statement.declarationList.declarations.flatMap((declaration) =>
		ts.isIdentifier(declaration.name) &&
		matchesContractExpression(declaration.initializer, isServiceKeyFactory)
			? [declaration.name.text]
			: [],
	);
}

export function locallyExportedNames(statement: ts.Statement) {
	if (ts.isExportAssignment(statement)) {
		return ts.isIdentifier(statement.expression)
			? [statement.expression.text]
			: [];
	}
	if (
		!ts.isExportDeclaration(statement) ||
		statement.moduleSpecifier ||
		!statement.exportClause ||
		!ts.isNamedExports(statement.exportClause)
	) {
		return [];
	}
	return statement.exportClause.elements.map(
		(element) => (element.propertyName ?? element.name).text,
	);
}
