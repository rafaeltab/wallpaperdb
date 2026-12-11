import {
	type AnyJsAstNode,
	type AnyJsCallArgument,
	type AnyJsExpression,
	type AnyJsObjectMember,
	type JsCallExpression,
	type JsObjectExpression,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import {
	identifierExpressionName,
	memberTargetAndProperty,
	unquoteStringToken,
	unwrapExpression,
} from "./ast-helpers.ts";
import { isBackendApplicationSource } from "./backend-effect-scope.ts";

const CAUSE_CONTEXT_KEYS = new Set([
	"cause",
	"causes",
	"error",
	"errors",
	"err",
	"failure",
	"failures",
	"defect",
	"diagnostic",
	"diagnostics",
]);

const NON_CAUSE_LITERAL_KINDS = new Set([
	"JS_STRING_LITERAL_EXPRESSION",
	"JS_TEMPLATE_EXPRESSION",
	"JS_NUMBER_LITERAL_EXPRESSION",
	"JS_BIGINT_LITERAL_EXPRESSION",
	"JS_BOOLEAN_LITERAL_EXPRESSION",
	"JS_NULL_LITERAL_EXPRESSION",
]);

const DIAGNOSTIC_MESSAGE =
	"requireEffectLogErrorCause: `Effect.logError` in backend code must include structured failure cause context so diagnostic telemetry is not dropped. Pass the error/Cause directly (`Effect.logError('...', cause)` or `Effect.logError(error)`), include a cause field in a structured payload (`{ cause: error.cause }`), or attach structured cause annotations with `Effect.annotateLogs({ cause })`.";

function stringLiteralValue(expression: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(expression);
	if (unwrapped?.kind !== "JS_STRING_LITERAL_EXPRESSION") return undefined;
	return unquoteStringToken(unwrapped.valueToken);
}

function objectMemberKey(member: AnyJsObjectMember) {
	if (member.kind === "JS_SHORTHAND_PROPERTY_OBJECT_MEMBER") {
		return member.name?.valueToken;
	}
	if (member.kind !== "JS_PROPERTY_OBJECT_MEMBER") return undefined;
	if (member.name?.kind === "JS_LITERAL_MEMBER_NAME") {
		return unquoteStringToken(member.name.value) ?? member.name.value;
	}
	if (member.name?.kind === "JS_COMPUTED_MEMBER_NAME") {
		return stringLiteralValue(member.name.expression);
	}
	return undefined;
}

function isEmptyOrNullishValue(expression: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(expression);
	if (!unwrapped || unwrapped.kind === "JS_NULL_LITERAL_EXPRESSION") {
		return true;
	}
	if (identifierExpressionName(unwrapped) === "undefined") return true;
	return stringLiteralValue(unwrapped) === "";
}

function objectHasCauseContext(object: JsObjectExpression) {
	for (const member of object.members) {
		if (member.kind === "JS_SPREAD") return true;
		const key = objectMemberKey(member);
		if (!key || !CAUSE_CONTEXT_KEYS.has(key)) continue;
		if (
			member.kind === "JS_SHORTHAND_PROPERTY_OBJECT_MEMBER" ||
			(member.kind === "JS_PROPERTY_OBJECT_MEMBER" &&
				!isEmptyOrNullishValue(member.value))
		) {
			return true;
		}
	}
	return false;
}

function isNonCauseLiteralOrText(
	expression: AnyJsExpression | undefined,
): boolean {
	const unwrapped = unwrapExpression(expression);
	if (!unwrapped || NON_CAUSE_LITERAL_KINDS.has(unwrapped.kind)) return true;
	if (identifierExpressionName(unwrapped) === "undefined") return true;
	if (unwrapped.kind === "JS_BINARY_EXPRESSION") {
		return (
			unwrapped.operatorToken === "+" &&
			(isNonCauseLiteralOrText(unwrapped.left) ||
				isNonCauseLiteralOrText(unwrapped.right))
		);
	}
	if (unwrapped.kind === "JS_CONDITIONAL_EXPRESSION") {
		return (
			isNonCauseLiteralOrText(unwrapped.consequent) &&
			isNonCauseLiteralOrText(unwrapped.alternate)
		);
	}
	return false;
}

function argumentHasCauseContext(arg: AnyJsCallArgument) {
	if (arg.kind === "JS_SPREAD") return true;
	const unwrapped = unwrapExpression(arg);
	if (!unwrapped) return false;
	if (unwrapped.kind === "JS_OBJECT_EXPRESSION") {
		return objectHasCauseContext(unwrapped);
	}
	return !isNonCauseLiteralOrText(unwrapped);
}

function isAnnotateLogsCallee(callee: AnyJsExpression | undefined) {
	const match = memberTargetAndProperty(unwrapExpression(callee));
	return match?.object === "Effect" && match.property === "annotateLogs";
}

function annotationKeyValueSuppliesCause(
	key: string | undefined,
	value: AnyJsCallArgument | undefined,
) {
	if (!key || !CAUSE_CONTEXT_KEYS.has(key) || !value) return false;
	return value.kind === "JS_SPREAD" || !isEmptyOrNullishValue(value);
}

function annotationArgsSupplyCause(args: readonly AnyJsCallArgument[]) {
	const first = args[0];
	if (!first) return false;
	if (first.kind === "JS_SPREAD") return true;
	const firstExpr = unwrapExpression(first);
	if (!firstExpr) return false;
	if (firstExpr.kind === "JS_OBJECT_EXPRESSION") {
		return objectHasCauseContext(firstExpr);
	}
	if (firstExpr.kind === "JS_STRING_LITERAL_EXPRESSION") {
		return annotationKeyValueSuppliesCause(
			unquoteStringToken(firstExpr.valueToken),
			args[1],
		);
	}
	return !isNonCauseLiteralOrText(firstExpr);
}

function operatorSuppliesCauseAnnotation(arg: AnyJsCallArgument) {
	if (arg.kind === "JS_SPREAD") return false;
	const expr = unwrapExpression(arg);
	return (
		expr?.kind === "JS_CALL_EXPRESSION" &&
		isAnnotateLogsCallee(expr.callee) &&
		annotationArgsSupplyCause(expr.arguments?.args ?? [])
	);
}

function enclosingNonParen(node: AnyJsAstNode) {
	let current = node.parent;
	while (current?.kind === "JS_PARENTHESIZED_EXPRESSION") {
		current = current.parent;
	}
	return current;
}

function isFirstCallArgument(call: JsCallExpression, target: AnyJsAstNode) {
	const first = call.arguments?.args[0];
	if (!first) return false;
	return (
		first === target || (first.text !== undefined && first.text === target.text)
	);
}

function isPipeCallee(callee: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(callee);
	return (
		identifierExpressionName(unwrapped) === "pipe" ||
		memberTargetAndProperty(unwrapped)?.property === "pipe"
	);
}

function enclosingCallAsFirstArgument(
	parent: AnyJsAstNode,
	target: AnyJsAstNode,
): JsCallExpression | undefined {
	if (parent.kind !== "JS_CALL_ARGUMENT_LIST") return undefined;
	const outerCall = parent.parent?.parent;
	if (outerCall?.kind !== "JS_CALL_EXPRESSION") return undefined;
	return isFirstCallArgument(outerCall, target) ? outerCall : undefined;
}

function inspectMethodPipe(
	parent: AnyJsAstNode,
): { matched: true } | { next: AnyJsAstNode } | undefined {
	if (
		parent.kind !== "JS_STATIC_MEMBER_EXPRESSION" ||
		parent.member?.kind !== "JS_NAME" ||
		parent.member.valueToken !== "pipe"
	) {
		return undefined;
	}
	const pipeCall = enclosingNonParen(parent);
	if (pipeCall?.kind !== "JS_CALL_EXPRESSION") return undefined;
	const args = pipeCall.arguments?.args ?? [];
	return args.some(operatorSuppliesCauseAnnotation)
		? { matched: true }
		: { next: pipeCall };
}

function inspectOuterCall(
	outerCall: JsCallExpression,
): { matched: true } | { next: AnyJsAstNode } | undefined {
	const args = outerCall.arguments?.args ?? [];
	if (isAnnotateLogsCallee(outerCall.callee)) {
		return annotationArgsSupplyCause(args.slice(1))
			? { matched: true }
			: { next: outerCall };
	}
	if (
		outerCall.callee?.kind === "JS_CALL_EXPRESSION" &&
		operatorSuppliesCauseAnnotation(outerCall.callee)
	) {
		return { matched: true };
	}
	if (isPipeCallee(outerCall.callee)) {
		return args.slice(1).some(operatorSuppliesCauseAnnotation)
			? { matched: true }
			: { next: outerCall };
	}
	return undefined;
}

function checkEnclosingPipeOrAnnotation(node: AnyJsAstNode): boolean {
	let current: AnyJsAstNode = node;
	while (true) {
		const parent = enclosingNonParen(current);
		if (!parent) return false;
		const methodStep = inspectMethodPipe(parent);
		if (methodStep) {
			if ("matched" in methodStep) return true;
			current = methodStep.next;
			continue;
		}
		const outerCall = enclosingCallAsFirstArgument(parent, current);
		const callStep = outerCall ? inspectOuterCall(outerCall) : undefined;
		if (!callStep) return false;
		if ("matched" in callStep) return true;
		current = callStep.next;
	}
}

export const requireEffectLogErrorCause = defineRule({
	query: ast("JS_CALL_EXPRESSION"),
	run(node, context) {
		if (!isBackendApplicationSource(context.filePath)) return;
		const callee = memberTargetAndProperty(unwrapExpression(node.callee));
		if (callee?.object !== "Effect" || callee.property !== "logError") return;
		const args = node.arguments?.args ?? [];
		if (
			args.some(argumentHasCauseContext) ||
			checkEnclosingPipeOrAnnotation(node)
		) {
			return;
		}
		registerDiagnostic(node, "error", DIAGNOSTIC_MESSAGE);
	},
});
