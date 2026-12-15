import type { AnyJsAstNode, AnyJsExpression } from "@biomejs/runtime/plugin";

// Backend code is each backend application's sources plus the Factory hexagon
// packages split out of apps/factory. Every Factory adapter package is a driven
// adapter as a whole. Factory platform holds the durable-state and process
// infrastructure those adapters share, so it is driven-adapter code like an
// application's shared adapter modules under src/adapters. Frontend, contract,
// fixture, and shared library packages stay outside backend scope.
const BACKEND_SOURCE_ROOTS = [
	{
		pattern: /(?:^|\/)apps\/(?!web(?:\/|$)|web-e2e(?:\/|$))[^/]+\/src\/(.*)$/,
		drivenAdapter: false,
	},
	{
		pattern: /(?:^|\/)packages\/factory-capabilities\/src\/(.*)$/,
		drivenAdapter: false,
	},
	{
		pattern: /(?:^|\/)packages\/factory-(?:adapter-[^/]+|platform)\/src\/(.*)$/,
		drivenAdapter: true,
	},
] as const;
const BACKEND_CAPABILITY_OR_ADAPTER_PATTERN = /^(?:capabilities|adapters)\//;
const TEST_FILE_PATTERN =
	/(?:^|\/)(?:test|tests|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

function backendSource(filePath: string) {
	const normalized = filePath.replaceAll("\\", "/");
	for (const root of BACKEND_SOURCE_ROOTS) {
		const match = root.pattern.exec(normalized);
		if (!match) continue;
		const relativePath = match[1];
		if (TEST_FILE_PATTERN.test(relativePath)) return undefined;
		return { relativePath, drivenAdapter: root.drivenAdapter };
	}
	return undefined;
}

export function isBackendApplicationSource(filePath: string) {
	return backendSource(filePath) !== undefined;
}

export function isBackendCapabilityOrDrivenAdapter(filePath: string) {
	const source = backendSource(filePath);
	return (
		source !== undefined &&
		(source.drivenAdapter ||
			BACKEND_CAPABILITY_OR_ADAPTER_PATTERN.test(source.relativePath))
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
