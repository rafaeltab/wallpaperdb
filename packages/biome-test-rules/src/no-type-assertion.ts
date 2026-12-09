import {
	type AnyTsType,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";

const VENDORED_SOURCE_PATTERN =
	/(?:^|\/)packages\/(?:crap-typescript-core|istanbul-lib-coverage)\/src\//;

const DIAGNOSTIC_MESSAGE =
	"noTypeAssertion: Avoid unchecked type assertions in production code. Parse external values with a structural schema (such as Zod), narrow with a type guard or `satisfies`, or—only when third-party types force a cast—add a narrow `// biome-ignore lint/plugin/noTypeAssertion: <reason>` suppression.";

function unwrapParenthesizedType(typeNode: AnyTsType | undefined) {
	let current = typeNode;
	while (current?.kind === "TS_PARENTHESIZED_TYPE") {
		current = current.ty;
	}
	return current;
}

function isConstAssertionType(typeNode: AnyTsType | undefined) {
	return (
		typeNode?.kind === "TS_REFERENCE_TYPE" &&
		!typeNode.typeArguments &&
		typeNode.name?.kind === "JS_REFERENCE_IDENTIFIER" &&
		typeNode.name.valueToken === "const"
	);
}

function isPermittedExpressionType(typeNode: AnyTsType | undefined) {
	if (isConstAssertionType(typeNode)) return true;
	return unwrapParenthesizedType(typeNode)?.kind === "TS_UNKNOWN_TYPE";
}

function isVendoredSource(filePath: string) {
	return VENDORED_SOURCE_PATTERN.test(filePath.replaceAll("\\", "/"));
}

export const noTypeAssertion = defineRule({
	query: ast(
		"TS_AS_EXPRESSION",
		"TS_AS_ASSIGNMENT",
		"TS_TYPE_ASSERTION_EXPRESSION",
		"TS_TYPE_ASSERTION_ASSIGNMENT",
	),
	run(node, context) {
		if (isVendoredSource(context.filePath)) return;
		const isExpression =
			node.kind === "TS_AS_EXPRESSION" ||
			node.kind === "TS_TYPE_ASSERTION_EXPRESSION";
		if (isExpression && isPermittedExpressionType(node.ty)) return;
		registerDiagnostic(node, "error", DIAGNOSTIC_MESSAGE);
	},
});
