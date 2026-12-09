import type { Binding, Scope } from "@biomejs/runtime/plugin";
import type { AnyJsAstNode } from "@biomejs/runtime/plugin";
import type { AnyJsIdentifierReference } from "@biomejs/runtime/plugin";
import type { NativeNode } from "./native-view.ts";
import { nativeView } from "./native-view.ts";
type Resolution =
	| "testContext"
	| "local"
	| { source: string; imported: string; local: string }
	| null;
type Definition =
	| { type: "Other" }
	| { type: "Variable"; node: SyntaxNode }
	| {
			type: "ImportBinding";
			parent: { source: { value: string } };
			node: { type: string; imported: { name: string; value?: string } };
	  };
import type { SyntaxNode, Context } from "./contracts.ts";
import { identifierValue, stringValue } from "./syntax.ts";

// The pinned accessor helpers use raw text for no-substitution templates.
function staticTemplateValue(node: NativeNode | undefined) {
	if (
		node?.kind !== "JS_TEMPLATE_EXPRESSION" ||
		node.tag ||
		!node.elements.every((e) => e.kind === "JS_TEMPLATE_CHUNK_ELEMENT")
	)
		return undefined;
	return node.elements.map((e) => e.text).join("");
}

function importedName(node: NativeNode) {
	return (
		staticTemplateValue(node) ??
		(/^["']/.test(node.text)
			? stringValue(node.text)
			: identifierValue(node.text))
	);
}

export const getScope = (context: Context, node: SyntaxNode) =>
	// biome-ignore lint/plugin/noTypeAssertion: node.native is an original Biome AnyJsAstNode wrapped via nativeView()
	context.model.scope(node.native as unknown as AnyJsAstNode);

export function definition(
	context: Context,
	identifier: SyntaxNode,
): Definition | undefined {
	const binding = context.model.binding(
		// biome-ignore lint/plugin/noTypeAssertion: identifier.native is an original Biome identifier node wrapped via nativeView()
		identifier.native as unknown as AnyJsIdentifierReference,
	);
	if (!binding) return undefined;
	const native = nativeView(binding.syntax());
	return (
		importDefinition(native) ??
		variableDefinition(context, identifier, binding, native)
	);
}

function importDefinition(native: NativeNode): Definition | undefined {
	const clause = native
		.ancestors()
		.find((node) =>
			[
				"JS_IMPORT_NAMED_CLAUSE",
				"JS_IMPORT_NAMESPACE_CLAUSE",
				"JS_IMPORT_COMBINED_CLAUSE",
			].includes(node.kind),
		);
	if (!clause?.source) return undefined;
	return {
		type: "ImportBinding",
		parent: { source: { value: stringValue(clause.source.text) } },
		node: importSpecifier(native),
	};
}

function importSpecifier(native: NativeNode) {
	const parent = native.parent;
	return {
		type:
			parent?.kind === "JS_NAMESPACE_IMPORT_SPECIFIER"
				? "ImportNamespaceSpecifier"
				: "ImportSpecifier",
		imported: { name: importedName(parent?.name ?? native) },
	};
}

function scopeOwner(identifier: SyntaxNode, scopeText: string) {
	let owner = identifier;
	while (owner.parent && owner.native.text !== scopeText) owner = owner.parent;
	return owner;
}

function containsRange(owner: SyntaxNode, node: SyntaxNode) {
	return node.range[0] >= owner.range[0] && node.range[1] <= owner.range[1];
}

function variableDefinition(
	context: Context,
	identifier: SyntaxNode,
	binding: Binding,
	native: NativeNode,
): Definition {
	const owner = scopeOwner(identifier, binding.scope().syntax().text);
	const name = identifierValue(native.text);
	const declaratorText = native.parent?.text;
	const variable = context.nodes.find(
		(node) =>
			node.type === "VariableDeclarator" &&
			node.id?.name === name &&
			node.native.text === declaratorText &&
			containsRange(owner, node),
	);
	return variable ? { type: "Variable", node: variable } : { type: "Other" };
}

// Translation of the pinned parser's resolveScope: inspect declaration kind,
// parameter shape and imports, rather than following arbitrary value aliases.
export function resolveScope(
	scope: Scope | undefined,
	identifier: string,
): Resolution {
	for (let current = scope; current; current = current.parent()) {
		const binding = current.getBinding(identifier);
		if (binding)
			return resolveBinding(current, nativeView(binding.syntax()), identifier);
	}
	return null;
}

function resolveBinding(
	scope: Scope,
	declaration: NativeNode,
	identifier: string,
): Resolution {
	const ancestors = declaration.ancestors();
	const parent = declaration.parent;
	return (
		contextParameter(declaration, ancestors, identifier) ??
		namedImport(parent, ancestors, identifier) ??
		extendedTest(scope, parent, identifier) ??
		destructuredImport(parent, ancestors, identifier) ??
		"local"
	);
}

const testFunctionNames = new Set(["it", "test", "fit", "xit", "xtest"]);
type ContextFunction = Extract<
	NativeNode,
	{
		kind:
			| "JS_ARROW_FUNCTION_EXPRESSION"
			| "JS_FUNCTION_EXPRESSION"
			| "JS_FUNCTION_DECLARATION";
	}
>;

function isContextFunction(node: NativeNode): node is ContextFunction {
	return (
		node.kind === "JS_ARROW_FUNCTION_EXPRESSION" ||
		node.kind === "JS_FUNCTION_EXPRESSION" ||
		node.kind === "JS_FUNCTION_DECLARATION"
	);
}
const callContainerKinds = new Set([
	"JS_CALL_ARGUMENT_LIST",
	"JS_CALL_ARGUMENTS",
	"JS_PARENTHESIZED_EXPRESSION",
]);

function isParameter(
	declaration: NativeNode,
	ancestors: readonly NativeNode[],
) {
	return (
		declaration.parent?.kind === "JS_ARROW_FUNCTION_EXPRESSION" ||
		ancestors.some((node) => node.kind === "JS_FORMAL_PARAMETER")
	);
}

function contextParameter(
	declaration: NativeNode,
	ancestors: readonly NativeNode[],
	identifier: string,
) {
	if (!isParameter(declaration, ancestors)) return undefined;
	const fn = ancestors.find(isContextFunction);
	const params = parameterBindings(fn);
	if (isContextParameter(params, fn, identifier)) return "testContext" as const;
	return undefined;
}

function parameterBindings(fn: ContextFunction | undefined) {
	const parameters = fn?.parameters;
	if (!parameters) return [];
	return (parameters.items ?? [parameters]).map(
		(param) => param.binding ?? param,
	);
}

function isContextParameter(
	params: readonly NativeNode[],
	fn: NativeNode | undefined,
	identifier: string,
) {
	const firstKey = bindingPropertyKey(firstObjectBindingProperty(params));
	if (identifierValue(firstKey ? firstKey.text : "") === identifier)
		return true;
	return (
		params.some((param) => param.kind === "JS_IDENTIFIER_BINDING") &&
		isBareTestCall(unwrapCallContainers(fn?.parent))
	);
}

function isBindingProperty(node: NativeNode) {
	return (
		node.kind === "JS_OBJECT_BINDING_PATTERN_PROPERTY" ||
		node.kind === "JS_OBJECT_BINDING_PATTERN_SHORTHAND_PROPERTY"
	);
}

function firstObjectBindingProperty(params: readonly NativeNode[]) {
	const object = params.find(
		(param) => param.kind === "JS_OBJECT_BINDING_PATTERN",
	);
	return object?.properties.find(isBindingProperty);
}

function bindingPropertyKey(property: NativeNode | undefined) {
	if (!property) return undefined;
	return property.member ?? property.identifier;
}

function unwrapCallContainers(node: NativeNode | undefined) {
	while (node && callContainerKinds.has(node.kind)) node = node.parent;
	return node;
}

function isBareTestCall(call: NativeNode | undefined) {
	if (call?.kind !== "JS_CALL_EXPRESSION") return false;
	const callee = call.callee;
	if (callee?.kind !== "JS_IDENTIFIER_EXPRESSION") return false;
	return testFunctionNames.has(identifierValue(callee.text));
}

function namedImport(
	parent: NativeNode | undefined,
	ancestors: readonly NativeNode[],
	identifier: string,
) {
	const clause = ancestors.find(
		(node) =>
			node.kind === "JS_IMPORT_NAMED_CLAUSE" ||
			node.kind === "JS_IMPORT_COMBINED_CLAUSE",
	);
	if (!clause?.source) return undefined;
	return resolveImportSpecifier(
		parent,
		clause.source,
		clause.typeToken,
		identifier,
	);
}

function resolveImportSpecifier(
	parent: NativeNode | undefined,
	source: NativeNode,
	typeToken: string | undefined,
	local: string,
) {
	switch (parent?.kind) {
		case "JS_NAMED_IMPORT_SPECIFIER": {
			if (!parent.name) return undefined;
			// The pinned Vitest parser accepts Identifier import names only.
			if (/^["']/.test(parent.name.text)) return "local" as const;
			return importResolution(
				source,
				typeToken,
				importedName(parent.name),
				local,
			);
		}
		case "JS_SHORTHAND_NAMED_IMPORT_SPECIFIER":
			return importResolution(source, typeToken, local, local);
	}
	return undefined;
}

function importResolution(
	source: NativeNode,
	typeToken: string | undefined,
	imported: string,
	local: string,
) {
	if (typeToken === "type") return "local" as const;
	return { source: stringValue(source.text), imported, local };
}

function extensionReceiver(parent: NativeNode | undefined) {
	const initializer = variableInitializer(parent);
	if (initializer?.kind !== "JS_CALL_EXPRESSION") return undefined;
	const callee = initializer.callee;
	if (callee?.kind !== "JS_STATIC_MEMBER_EXPRESSION") return undefined;
	return receiverOfExtend(callee);
}

function variableInitializer(parent: NativeNode | undefined) {
	return parent?.kind === "JS_VARIABLE_DECLARATOR"
		? parent.initializer?.expression
		: undefined;
}

function receiverOfExtend(
	callee: Extract<NativeNode, { kind: "JS_STATIC_MEMBER_EXPRESSION" }>,
) {
	if (!callee.member || identifierValue(callee.member.text) !== "extend")
		return undefined;
	const receiver = callee.object;
	return receiver ? identifierValue(receiver.text.split(".")[0]) : undefined;
}

function extendedTest(
	scope: Scope,
	parent: NativeNode | undefined,
	identifier: string,
) {
	const root = extensionReceiver(parent);
	if (!root || root === identifier) return undefined;
	const base = resolveScope(scope, root);
	if (isTestImport(base)) return { ...base, local: identifier };
	return undefined;
}

function isTestImport(base: Resolution): base is Extract<Resolution, object> {
	return (
		!!base && typeof base === "object" && testFunctionNames.has(base.imported)
	);
}

function destructuredImport(
	parent: NativeNode | undefined,
	ancestors: readonly NativeNode[],
	identifier: string,
) {
	if (!parent || !isBindingProperty(parent)) return undefined;
	const declarator = ancestors.find(
		(node) => node.kind === "JS_VARIABLE_DECLARATOR",
	);
	const source = destructuredModuleSource(variableInitializer(declarator));
	const key = unwrapComputedKey(bindingPropertyKey(parent));
	if (source === undefined || !key) return undefined;
	return { source, imported: importedName(key), local: identifier };
}

// The pinned parser accepts destructuring from an awaited import or require call.
function destructuredModuleSource(initializer: NativeNode | undefined) {
	const loader =
		awaitedImport(initializer) ??
		(isRequireCall(initializer) ? initializer : undefined);
	return staticModuleSource(loader?.arguments?.args[0]);
}

function awaitedImport(initializer: NativeNode | undefined) {
	if (initializer?.kind !== "JS_AWAIT_EXPRESSION") return undefined;
	const argument = initializer.argument;
	if (argument?.kind === "JS_IMPORT_CALL_EXPRESSION") return argument;
	return undefined;
}

function isRequireCall(
	node: NativeNode | undefined,
): node is Extract<NativeNode, { kind: "JS_CALL_EXPRESSION" }> {
	if (node?.kind !== "JS_CALL_EXPRESSION") return false;
	const callee = node.callee;
	return (
		callee?.kind === "JS_IDENTIFIER_EXPRESSION" &&
		identifierValue(callee.text) === "require"
	);
}

function staticModuleSource(source: NativeNode | undefined) {
	if (source?.kind === "JS_STRING_LITERAL_EXPRESSION")
		return stringValue(source.text);
	return staticTemplateValue(source);
}

function unwrapComputedKey(key: NativeNode | undefined) {
	return key?.kind === "JS_COMPUTED_MEMBER_NAME" ? key.expression : key;
}
