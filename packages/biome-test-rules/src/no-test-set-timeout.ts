import {
	type AnyJsAstNode,
	type AnyJsCallArgument,
	type AnyJsExpression,
	type Binding,
	type SemanticModel,
	defineRule,
	registerDiagnostic,
	semantic,
} from "@biomejs/runtime/plugin";
import {
	identifierExpressionName,
	staticMemberPropertyName,
	unquoteStringToken,
	unwrapExpression,
} from "./ast-helpers.ts";

const GLOBAL_TIMER_OBJECTS = new Set([
	"globalThis",
	"window",
	"global",
	"self",
]);

const TIMER_MODULES = new Set([
	"timers",
	"node:timers",
	"timers/promises",
	"node:timers/promises",
]);

const MAX_ALIAS_DEPTH = 8;

// Test code is every test/spec file plus the sources of shared test-fixture
// workspaces (such as packages/factory-test-fixtures), which hold suite support
// code that previously lived under a test directory.
const TEST_CODE_PATTERN =
	/(?:^|\/)(?:test|tests|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)packages\/[^/]*test-fixtures\/src\//;

function isTestCode(filePath: string) {
	return TEST_CODE_PATTERN.test(filePath.replaceAll("\\", "/"));
}

const DIAGNOSTIC_MESSAGE =
	"noTestSetTimeout: Avoid raw `setTimeout` sleeps in tests. Await an observable condition with a bounded deadline (such as `vi.waitFor`, `expect.poll`, `waitFor`, or event/promise gates) or use fake timers, or—strictly where a test directly exercises timer, retry, or deadline mechanics—add a narrow `// biome-ignore lint/plugin/noTestSetTimeout: <reason>` suppression.";

function unquotedOrIdentifier(token: string | undefined) {
	if (!token) return undefined;
	return unquoteStringToken(token) ?? token;
}

function isTimerModuleToken(token: string | undefined) {
	const value = unquoteStringToken(token);
	return value !== undefined && TIMER_MODULES.has(value);
}

function enclosingImportSource(node: AnyJsAstNode | undefined) {
	let current = node;
	for (let step = 0; step < 5 && current; step++) {
		if (
			current.kind === "JS_IMPORT_NAMED_CLAUSE" ||
			current.kind === "JS_IMPORT_DEFAULT_CLAUSE" ||
			current.kind === "JS_IMPORT_NAMESPACE_CLAUSE" ||
			current.kind === "JS_IMPORT_COMBINED_CLAUSE"
		) {
			return current.source?.valueToken;
		}
		current = current.parent;
	}
	return undefined;
}

function enclosingDeclarator(node: AnyJsAstNode | undefined) {
	let current = node;
	for (let step = 0; step < 5 && current; step++) {
		if (current.kind === "JS_VARIABLE_DECLARATOR") return current;
		current = current.parent;
	}
	return undefined;
}

function namedImportExportName(syntax: AnyJsAstNode, parent: AnyJsAstNode) {
	if (parent.kind === "JS_SHORTHAND_NAMED_IMPORT_SPECIFIER") {
		return syntax.kind === "JS_IDENTIFIER_BINDING"
			? syntax.nameToken
			: undefined;
	}
	if (parent.kind === "JS_NAMED_IMPORT_SPECIFIER") {
		return parent.name?.kind === "JS_LITERAL_EXPORT_NAME"
			? unquotedOrIdentifier(parent.name.value)
			: undefined;
	}
	return undefined;
}

function destructuredPropertyName(syntax: AnyJsAstNode, parent: AnyJsAstNode) {
	if (parent.kind === "JS_OBJECT_BINDING_PATTERN_SHORTHAND_PROPERTY") {
		return syntax.kind === "JS_IDENTIFIER_BINDING"
			? syntax.nameToken
			: undefined;
	}
	if (parent.kind === "JS_OBJECT_BINDING_PATTERN_PROPERTY") {
		const member = parent.member;
		if (member?.kind === "JS_LITERAL_MEMBER_NAME") {
			return unquotedOrIdentifier(member.value);
		}
	}
	return undefined;
}

function stringLiteralArgToken(arg: AnyJsCallArgument | undefined) {
	if (!arg || arg.kind === "JS_SPREAD") return undefined;
	const unwrapped = unwrapExpression(arg);
	return unwrapped?.kind === "JS_STRING_LITERAL_EXPRESSION"
		? unwrapped.valueToken
		: undefined;
}

function isTimerModuleLoad(expression: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(expression);
	const loader =
		unwrapped?.kind === "JS_AWAIT_EXPRESSION"
			? unwrapExpression(unwrapped.argument)
			: unwrapped;
	if (!loader) return false;
	if (loader.kind === "JS_IMPORT_CALL_EXPRESSION") {
		return isTimerModuleToken(stringLiteralArgToken(loader.arguments?.args[0]));
	}
	if (
		loader.kind === "JS_CALL_EXPRESSION" &&
		identifierExpressionName(loader.callee) === "require"
	) {
		return isTimerModuleToken(stringLiteralArgToken(loader.arguments?.args[0]));
	}
	return false;
}

function isTimerHostBinding(
	binding: Binding,
	model: SemanticModel,
	depth: number,
): boolean {
	if (depth > MAX_ALIAS_DEPTH) return false;
	const syntax = binding.syntax();
	const parent = syntax.parent;
	if (!parent) return false;
	if (
		parent.kind === "JS_DEFAULT_IMPORT_SPECIFIER" ||
		parent.kind === "JS_NAMESPACE_IMPORT_SPECIFIER"
	) {
		return isTimerModuleToken(enclosingImportSource(parent.parent));
	}
	if (parent.kind === "JS_VARIABLE_DECLARATOR") {
		return isTimerHostExpression(
			parent.initializer?.expression,
			model,
			depth + 1,
		);
	}
	return false;
}

function isTimerHostExpression(
	expression: AnyJsExpression | undefined,
	model: SemanticModel,
	depth: number,
): boolean {
	if (depth > MAX_ALIAS_DEPTH) return false;
	const unwrapped = unwrapExpression(expression);
	if (!unwrapped) return false;
	if (unwrapped.kind === "JS_IDENTIFIER_EXPRESSION") {
		const name = unwrapped.name;
		if (!name) return false;
		const binding = model.binding(name);
		if (!binding) return GLOBAL_TIMER_OBJECTS.has(name.valueToken ?? "");
		return isTimerHostBinding(binding, model, depth + 1);
	}
	return isTimerModuleLoad(unwrapped);
}

function isTimerSetTimeoutBinding(
	binding: Binding,
	model: SemanticModel,
	depth: number,
): boolean {
	if (depth > MAX_ALIAS_DEPTH) return false;
	const syntax = binding.syntax();
	const parent = syntax.parent;
	if (!parent) return false;
	const imported = namedImportExportName(syntax, parent);
	if (imported !== undefined) {
		return (
			imported === "setTimeout" &&
			isTimerModuleToken(enclosingImportSource(parent.parent))
		);
	}
	const destructured = destructuredPropertyName(syntax, parent);
	if (destructured !== undefined) {
		if (destructured !== "setTimeout") return false;
		const declarator = enclosingDeclarator(parent.parent);
		return isTimerHostExpression(
			declarator?.initializer?.expression,
			model,
			depth + 1,
		);
	}
	if (parent.kind === "JS_VARIABLE_DECLARATOR") {
		return isTimerSetTimeoutExpression(
			parent.initializer?.expression,
			model,
			depth + 1,
		);
	}
	return false;
}

function isTimerSetTimeoutExpression(
	expression: AnyJsExpression | undefined,
	model: SemanticModel,
	depth: number,
): boolean {
	if (depth > MAX_ALIAS_DEPTH) return false;
	const unwrapped = unwrapExpression(expression);
	if (!unwrapped) return false;
	if (unwrapped.kind === "JS_IDENTIFIER_EXPRESSION") {
		const name = unwrapped.name;
		if (!name) return false;
		const binding = model.binding(name);
		if (!binding) return name.valueToken === "setTimeout";
		return isTimerSetTimeoutBinding(binding, model, depth + 1);
	}
	if (
		unwrapped.kind === "JS_STATIC_MEMBER_EXPRESSION" ||
		unwrapped.kind === "JS_COMPUTED_MEMBER_EXPRESSION"
	) {
		return (
			staticMemberPropertyName(unwrapped) === "setTimeout" &&
			isTimerHostExpression(unwrapped.object, model, depth + 1)
		);
	}
	return false;
}

export const noTestSetTimeout = defineRule({
	query: semantic("JS_CALL_EXPRESSION"),
	run(node, context) {
		if (!isTestCode(context.filePath)) return;
		if (!isTimerSetTimeoutExpression(node.callee, context.model, 0)) return;
		registerDiagnostic(node, "error", DIAGNOSTIC_MESSAGE);
	},
});
