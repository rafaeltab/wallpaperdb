import type { AnyJsAstNode, AnyJsExpression } from "@biomejs/runtime/plugin";

const BACKEND_APP_SOURCE_PATTERN =
	/(?:^|\/)apps\/(?!web(?:\/|$)|web-e2e(?:\/|$))[^/]+\/src\//;
const BACKEND_CAPABILITY_OR_ADAPTER_PATTERN =
	/(?:^|\/)apps\/(?!web(?:\/|$)|web-e2e(?:\/|$))[^/]+\/src\/(?:capabilities|adapters)\//;
const TEST_FILE_PATTERN =
	/(?:^|\/)(?:test|tests|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function normalizePath(filePath: string) {
	return filePath.replaceAll("\\", "/");
}

export function isBackendApplicationSource(filePath: string) {
	const normalized = normalizePath(filePath);
	return (
		BACKEND_APP_SOURCE_PATTERN.test(normalized) &&
		!TEST_FILE_PATTERN.test(normalized)
	);
}

export function isBackendCapabilityOrDrivenAdapter(filePath: string) {
	const normalized = normalizePath(filePath);
	return (
		BACKEND_CAPABILITY_OR_ADAPTER_PATTERN.test(normalized) &&
		!TEST_FILE_PATTERN.test(normalized)
	);
}

export function unwrapExpression(
	expression: AnyJsExpression | undefined,
): AnyJsExpression | undefined {
	let current = expression;
	while (current?.kind === "JS_PARENTHESIZED_EXPRESSION") {
		current = current.expression;
	}
	return current;
}

export function unquoteStringToken(token: string | undefined) {
	if (!token || token.length < 2) return undefined;
	const quote = token[0];
	if ((quote !== '"' && quote !== "'") || token.at(-1) !== quote) {
		return undefined;
	}
	return token.slice(1, -1);
}

export function identifierExpressionName(
	expression: AnyJsExpression | undefined,
) {
	const unwrapped = unwrapExpression(expression);
	return unwrapped?.kind === "JS_IDENTIFIER_EXPRESSION"
		? unwrapped.name?.valueToken
		: undefined;
}

export function staticMemberPropertyName(node: AnyJsAstNode | undefined) {
	if (node?.kind === "JS_STATIC_MEMBER_EXPRESSION") {
		return node.member?.kind === "JS_NAME" ? node.member.valueToken : undefined;
	}
	if (node?.kind === "JS_COMPUTED_MEMBER_EXPRESSION") {
		const member = unwrapExpression(node.member);
		return member?.kind === "JS_STRING_LITERAL_EXPRESSION"
			? unquoteStringToken(member.valueToken)
			: undefined;
	}
	return undefined;
}

export function memberTargetAndProperty(node: AnyJsAstNode | undefined) {
	if (
		node?.kind !== "JS_STATIC_MEMBER_EXPRESSION" &&
		node?.kind !== "JS_COMPUTED_MEMBER_EXPRESSION"
	) {
		return undefined;
	}
	const object = identifierExpressionName(node.object);
	const property = staticMemberPropertyName(node);
	if (!object || !property) return undefined;
	return { object, property };
}
