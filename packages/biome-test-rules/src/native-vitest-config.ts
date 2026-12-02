import {
	type AnyJsAstNode,
	type AnyJsNamedImportSpecifier,
	type JsImportNamedClause,
	type JsModuleItemList,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";

const sharedHelpers = new Set(["defineNativeConfig", "defineBrowserConfig"]);
const webHelpers = new Set([...sharedHelpers, "defineWebConfig"]);

function allowedHelpers(filePath: string) {
	return /(?:^|\/)apps\/web\/[^/]+$/.test(filePath.replaceAll("\\", "/"))
		? webHelpers
		: sharedHelpers;
}

function isSharedConfigImport(clause: JsImportNamedClause) {
	return (
		!clause.typeToken &&
		clause.source?.valueToken?.slice(1, -1) === "@wallpaperdb/vitest-config"
	);
}

function sharedConfigImport(item: AnyJsAstNode) {
	if (item.kind !== "JS_IMPORT") return undefined;
	const clause = item.importClause;
	if (clause?.kind === "JS_IMPORT_NAMED_CLAUSE" && isSharedConfigImport(clause))
		return clause;
	return undefined;
}

function sharedConfigSpecifiers(
	item: AnyJsAstNode,
): readonly AnyJsNamedImportSpecifier[] {
	return sharedConfigImport(item)?.namedSpecifiers?.specifiers ?? [];
}

function valueImportName(specifier: AnyJsNamedImportSpecifier) {
	if (
		specifier.kind !== "JS_SHORTHAND_NAMED_IMPORT_SPECIFIER" ||
		specifier.typeToken
	)
		return undefined;
	const name = specifier.localName;
	return name?.kind === "JS_IDENTIFIER_BINDING" ? name.nameToken : undefined;
}

function importedHelpers(
	items: JsModuleItemList,
	allowed: ReadonlySet<string>,
) {
	const helpers = new Set<string>();
	for (const item of items) {
		for (const specifier of sharedConfigSpecifiers(item)) {
			const name = valueImportName(specifier);
			if (name && allowed.has(name)) helpers.add(name);
		}
	}
	return helpers;
}

function defaultExportExpression(item: AnyJsAstNode) {
	if (item.kind !== "JS_EXPORT") return undefined;
	const clause = item.exportClause;
	return clause?.kind === "JS_EXPORT_DEFAULT_EXPRESSION_CLAUSE"
		? clause.expression
		: undefined;
}

function identifierName(node: AnyJsAstNode | undefined) {
	return node?.kind === "JS_IDENTIFIER_EXPRESSION"
		? node.name?.valueToken
		: undefined;
}

function calledIdentifier(expression: AnyJsAstNode | undefined) {
	return expression?.kind === "JS_CALL_EXPRESSION"
		? identifierName(expression.callee)
		: undefined;
}

export const requireNativeVitestConfig = defineRule({
	query: ast("JS_MODULE"),
	run(module, context) {
		const items = module.items;
		const helpers = importedHelpers(items, allowedHelpers(context.filePath));
		const exportsSharedConfig = items.some((item) =>
			helpers.has(calledIdentifier(defaultExportExpression(item)) ?? ""),
		);
		if (!exportsSharedConfig)
			registerDiagnostic(
				module,
				"error",
				'requireNativeVitestConfig: Use defineNativeConfig or defineBrowserConfig from "@wallpaperdb/vitest-config". The defineWebConfig helper is reserved for apps/web.',
			);
	},
});

function staticStringToken(node: AnyJsAstNode | undefined) {
	return node?.kind === "JS_STRING_LITERAL_EXPRESSION"
		? node.valueToken
		: undefined;
}

function propertyNameToken(name: AnyJsAstNode | undefined) {
	switch (name?.kind) {
		case "JS_COMPUTED_MEMBER_NAME":
			return staticStringToken(name.expression);
		case "JS_LITERAL_MEMBER_NAME":
			return name.value;
		case "JS_REFERENCE_IDENTIFIER":
			return name.valueToken;
	}
	return undefined;
}

export const noVitestRunnerOverride = defineRule({
	query: ast(
		"JS_PROPERTY_OBJECT_MEMBER",
		"JS_SHORTHAND_PROPERTY_OBJECT_MEMBER",
	),
	run(member) {
		const key = propertyNameToken(member.name)?.replace(/^['"]|['"]$/g, "");
		if (key !== "viteModuleRunner" && key !== "nodeLoader") return;
		registerDiagnostic(
			member,
			"error",
			"noVitestRunnerOverride: Configure the module runner through the shared Vitest config.",
		);
	},
});
