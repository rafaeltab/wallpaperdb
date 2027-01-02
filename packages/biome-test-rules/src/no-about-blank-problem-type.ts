import {
	type AnyJsAstNode,
	type AnyJsCallArgument,
	type AnyJsClassMember,
	type AnyJsExpression,
	type AnyJsObjectMember,
	type AnyTsReturnType,
	type AnyTsType,
	type JsCallExpression,
	type JsClassDeclaration,
	type JsClassExpression,
	type JsObjectExpression,
	type JsVariableDeclarator,
	type SemanticModel,
	ast,
	defineRule,
	registerDiagnostic,
	semantic,
} from "@biomejs/runtime/plugin";
import {
	identifierExpressionName,
	staticMemberPropertyName,
	unquoteStringToken,
} from "./ast-helpers.ts";
import {
	MAX_ALIAS_DEPTH,
	PROHIBITED_URI_PATTERN,
	decodeQuotedLiteral,
	evaluateUriParts,
	isDirectAboutBlankLiteral,
	isUriLikeParts,
	isValidProblemUriParts,
	literalText,
	resolveConstIdentifierInitializer,
	unwrapTypeWrappers,
} from "./problem-uri.ts";
import { isTestFixtureSource, workspacePath } from "./workspace-path.ts";

// Browser frontends are excluded as whole workspaces; vendored and shared
// test-fixture workspaces only for their sources.
const EXCLUDED_WORKSPACES = new Set([
	"apps/web",
	"apps/web-e2e",
	"packages/factory-frontend",
]);
const EXCLUDED_SOURCE_WORKSPACES = new Set([
	"packages/crap-typescript-core",
	"packages/istanbul-lib-coverage",
]);

const PROBLEM_NAME_PATTERN = /problem/i;
const PROBLEM_CONTEXT_KEYS = new Set(["title", "detail", "instance"]);
const FUNCTION_KINDS = new Set([
	"JS_FUNCTION_DECLARATION",
	"JS_FUNCTION_EXPRESSION",
	"JS_ARROW_FUNCTION_EXPRESSION",
	"JS_METHOD_CLASS_MEMBER",
	"JS_METHOD_OBJECT_MEMBER",
]);
const SEND_WRAPPER_KINDS = new Set([
	"JS_PARENTHESIZED_EXPRESSION",
	"JS_CONDITIONAL_EXPRESSION",
	"TS_AS_EXPRESSION",
	"TS_SATISFIES_EXPRESSION",
	"TS_NON_NULL_ASSERTION_EXPRESSION",
]);
const TRANSPARENT_ANCESTOR_KINDS = new Set([
	"JS_PARENTHESIZED_EXPRESSION",
	"JS_CONDITIONAL_EXPRESSION",
]);

const ABOUT_BLANK_DIAGNOSTIC_MESSAGE =
	"noAboutBlankProblemType: RFC 9457 Problem Details type URIs must not use `about:blank`. Use an explicit, stable problem-type URI (`https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md`), or—only for a verified non-Problem-Details exception—add a narrow `// biome-ignore lint/plugin/noAboutBlankProblemType: <reason>` suppression.";

const INVALID_URI_DIAGNOSTIC_MESSAGE =
	"requireProblemDetailsTypeUri: RFC 9457 Problem Details `type` URIs must match `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md` (lowercase kebab-case `<type>` slug). Use that problem-type URI format, or—only for a verified non-WallpaperDB exception—add a narrow `// biome-ignore lint/plugin/requireProblemDetailsTypeUri: <reason>` suppression.";

function isExcludedSource(filePath: string) {
	const { workspace, relativePath } = workspacePath(filePath);
	if (workspace === undefined) return false;
	return (
		EXCLUDED_WORKSPACES.has(workspace) ||
		(EXCLUDED_SOURCE_WORKSPACES.has(workspace) &&
			relativePath.startsWith("src/")) ||
		isTestFixtureSource(workspace, relativePath)
	);
}

function memberNameKey(name: AnyJsAstNode | undefined): string | undefined {
	if (name?.kind === "JS_LITERAL_MEMBER_NAME") {
		return unquoteStringToken(name.value) ?? name.value;
	}
	if (name?.kind === "JS_COMPUTED_MEMBER_NAME") {
		const expr = unwrapTypeWrappers(name.expression);
		if (expr?.kind === "JS_STRING_LITERAL_EXPRESSION") {
			return decodeQuotedLiteral(expr.valueToken);
		}
	}
	return undefined;
}

function objectMemberKey(member: AnyJsObjectMember) {
	if (member.kind === "JS_SHORTHAND_PROPERTY_OBJECT_MEMBER") {
		return member.name?.valueToken;
	}
	if (member.kind !== "JS_PROPERTY_OBJECT_MEMBER") return undefined;
	return memberNameKey(member.name);
}

function classMemberKey(member: AnyJsClassMember) {
	if (member.kind !== "JS_PROPERTY_CLASS_MEMBER") return undefined;
	return memberNameKey(member.name);
}

function checkConditionalTypeExpression(
	branches: readonly (AnyJsExpression | undefined)[],
	reportNode: AnyJsAstNode,
	model: SemanticModel | undefined,
	requireUriLike: boolean,
	keepReportNode: boolean,
	depth: number,
): void {
	for (const branch of branches) {
		checkProblemTypeExpression(
			branch,
			keepReportNode ? reportNode : (branch ?? reportNode),
			model,
			requireUriLike,
			keepReportNode,
			depth + 1,
		);
	}
}

function checkProblemTypeExpression(
	expression: AnyJsExpression | undefined,
	reportNode: AnyJsAstNode,
	model: SemanticModel | undefined,
	requireUriLike: boolean,
	keepReportNode: boolean,
	depth: number,
): void {
	if (depth > MAX_ALIAS_DEPTH) return;
	const unwrapped = unwrapTypeWrappers(expression);
	if (!unwrapped) return;

	if (unwrapped.kind === "JS_IDENTIFIER_EXPRESSION") {
		const initializer = resolveConstIdentifierInitializer(
			unwrapped.name,
			model,
		);
		if (initializer) {
			checkProblemTypeExpression(
				initializer,
				reportNode,
				model,
				requireUriLike,
				true,
				depth + 1,
			);
		}
		return;
	}

	if (unwrapped.kind === "JS_CONDITIONAL_EXPRESSION") {
		checkConditionalTypeExpression(
			[unwrapped.consequent, unwrapped.alternate],
			reportNode,
			model,
			requireUriLike,
			keepReportNode,
			depth,
		);
		return;
	}

	if (isDirectAboutBlankLiteral(unwrapped, model, depth)) return;

	const parts = evaluateUriParts(unwrapped, model, depth);
	if (!parts) return;
	if (requireUriLike && !isUriLikeParts(parts)) return;
	if (isValidProblemUriParts(parts)) return;
	registerDiagnostic(reportNode, "error", INVALID_URI_DIAGNOSTIC_MESSAGE);
}

function stringArgValue(arg: AnyJsCallArgument | undefined) {
	if (!arg || arg.kind === "JS_SPREAD") return undefined;
	const unwrapped = unwrapTypeWrappers(arg);
	if (
		unwrapped?.kind === "JS_STRING_LITERAL_EXPRESSION" ||
		unwrapped?.kind === "JS_TEMPLATE_EXPRESSION"
	) {
		return literalText(unwrapped);
	}
	return undefined;
}

function typeMentionsProblem(
	typeNode: AnyTsType | AnyTsReturnType | undefined,
): boolean {
	if (!typeNode) return false;
	if (typeNode.kind === "TS_PARENTHESIZED_TYPE") {
		return typeMentionsProblem(typeNode.ty);
	}
	if (typeNode.kind !== "TS_REFERENCE_TYPE") return false;
	const name = typeNode.name;
	if (name?.kind === "JS_REFERENCE_IDENTIFIER") {
		return PROBLEM_NAME_PATTERN.test(name.valueToken ?? "");
	}
	if (name?.kind === "TS_QUALIFIED_NAME") {
		return PROBLEM_NAME_PATTERN.test(name.right?.valueToken ?? "");
	}
	return false;
}

function memberCallReceiver(
	callee: AnyJsExpression | undefined,
): AnyJsExpression | undefined {
	if (
		callee?.kind === "JS_STATIC_MEMBER_EXPRESSION" ||
		callee?.kind === "JS_COMPUTED_MEMBER_EXPRESSION"
	) {
		return callee.object;
	}
	return undefined;
}

function isProblemJsonContentTypeCall(call: JsCallExpression): boolean {
	const method = staticMemberPropertyName(call.callee);
	const args = call.arguments?.args ?? [];
	if (method === "type") {
		return (
			stringArgValue(args[0])
				?.toLowerCase()
				.includes("application/problem+json") ?? false
		);
	}
	if (method === "header") {
		return (
			stringArgValue(args[0])?.toLowerCase() === "content-type" &&
			(stringArgValue(args[1])
				?.toLowerCase()
				.includes("application/problem+json") ??
				false)
		);
	}
	return false;
}

function findEnclosingSendCall(
	object: JsObjectExpression,
): JsCallExpression | undefined {
	let current: AnyJsAstNode | undefined = object.parent;
	while (current && SEND_WRAPPER_KINDS.has(current.kind)) {
		current = current.parent;
	}
	if (current?.kind !== "JS_CALL_ARGUMENT_LIST") return undefined;
	const call = current.parent?.parent;
	if (
		call?.kind !== "JS_CALL_EXPRESSION" ||
		staticMemberPropertyName(call.callee) !== "send"
	) {
		return undefined;
	}
	return call;
}

function hasProblemJsonContentTypeInChain(object: JsObjectExpression): boolean {
	const sendCall = findEnclosingSendCall(object);
	if (!sendCall) return false;
	let receiver = memberCallReceiver(sendCall.callee);
	for (let step = 0; step < 8 && receiver; step++) {
		const unwrapped = unwrapTypeWrappers(receiver);
		if (unwrapped?.kind !== "JS_CALL_EXPRESSION") break;
		if (isProblemJsonContentTypeCall(unwrapped)) return true;
		receiver = memberCallReceiver(unwrapped.callee);
	}
	return false;
}

function bindingMentionsProblem(node: AnyJsAstNode | undefined): boolean {
	return (
		node?.kind === "JS_IDENTIFIER_BINDING" &&
		PROBLEM_NAME_PATTERN.test(node.nameToken ?? "")
	);
}

function variableDeclaratorMentionsProblem(
	declarator: JsVariableDeclarator,
): boolean {
	const annotation = declarator.variableAnnotation;
	const annotatedType =
		annotation?.kind === "TS_TYPE_ANNOTATION"
			? annotation.ty
			: annotation?.kind === "TS_DEFINITE_VARIABLE_ANNOTATION"
				? annotation.typeAnnotation?.ty
				: undefined;
	return (
		typeMentionsProblem(annotatedType) ||
		bindingMentionsProblem(declarator.id)
	);
}

function arrowMentionsProblem(fn: AnyJsAstNode): boolean {
	if (fn.kind !== "JS_ARROW_FUNCTION_EXPRESSION") return false;
	if (typeMentionsProblem(fn.returnTypeAnnotation?.ty)) return true;
	const init = fn.parent;
	const decl =
		init?.kind === "JS_INITIALIZER_CLAUSE" ? init.parent : undefined;
	return (
		decl?.kind === "JS_VARIABLE_DECLARATOR" &&
		variableDeclaratorMentionsProblem(decl)
	);
}

function methodMentionsProblem(fn: AnyJsAstNode): boolean {
	if (
		fn.kind !== "JS_METHOD_CLASS_MEMBER" &&
		fn.kind !== "JS_METHOD_OBJECT_MEMBER"
	) {
		return false;
	}
	return (
		PROBLEM_NAME_PATTERN.test(memberNameKey(fn.name) ?? "") ||
		typeMentionsProblem(fn.returnTypeAnnotation?.ty)
	);
}

function functionNodeMentionsProblem(fn: AnyJsAstNode): boolean {
	if (
		fn.kind === "JS_FUNCTION_DECLARATION" ||
		fn.kind === "JS_FUNCTION_EXPRESSION"
	) {
		return (
			bindingMentionsProblem(fn.id) ||
			typeMentionsProblem(fn.returnTypeAnnotation?.ty)
		);
	}
	return arrowMentionsProblem(fn) || methodMentionsProblem(fn);
}

function enclosingFunctionMentionsProblem(start: AnyJsAstNode): boolean {
	let fn: AnyJsAstNode | undefined =
		start.kind === "JS_ARROW_FUNCTION_EXPRESSION" ? start : start.parent;
	while (fn && !FUNCTION_KINDS.has(fn.kind)) {
		fn = fn.parent;
	}
	return fn !== undefined && functionNodeMentionsProblem(fn);
}

function isStrictProblemContext(object: JsObjectExpression): boolean {
	let current: AnyJsAstNode | undefined = object.parent;
	for (let step = 0; step < 6 && current; step++) {
		if (TRANSPARENT_ANCESTOR_KINDS.has(current.kind)) {
			current = current.parent;
			continue;
		}
		if (
			current.kind === "TS_SATISFIES_EXPRESSION" ||
			current.kind === "TS_AS_EXPRESSION"
		) {
			if (typeMentionsProblem(current.ty)) return true;
			current = current.parent;
			continue;
		}
		if (current.kind === "JS_INITIALIZER_CLAUSE") {
			return (
				current.parent?.kind === "JS_VARIABLE_DECLARATOR" &&
				variableDeclaratorMentionsProblem(current.parent)
			);
		}
		if (
			current.kind === "JS_RETURN_STATEMENT" ||
			current.kind === "JS_ARROW_FUNCTION_EXPRESSION"
		) {
			return enclosingFunctionMentionsProblem(current);
		}
		break;
	}
	return false;
}

function inspectObjectMembers(node: JsObjectExpression) {
	let typeMember: AnyJsObjectMember | undefined;
	let hasStatus = false;
	let hasContextKey = false;
	for (const member of node.members) {
		const key = objectMemberKey(member);
		if (key === "type") typeMember = member;
		else if (key === "status") hasStatus = true;
		else if (key !== undefined && PROBLEM_CONTEXT_KEYS.has(key)) {
			hasContextKey = true;
		}
	}
	return { typeMember, hasProblemShape: hasStatus && hasContextKey };
}

function checkProblemDetailsObject(
	node: JsObjectExpression,
	model: SemanticModel | undefined,
) {
	const { typeMember, hasProblemShape } = inspectObjectMembers(node);
	if (!typeMember) return;
	const inProblemJsonSend = hasProblemJsonContentTypeInChain(node);
	if (!inProblemJsonSend && !hasProblemShape) return;

	const requireUriLike = !inProblemJsonSend && !isStrictProblemContext(node);
	if (typeMember.kind === "JS_PROPERTY_OBJECT_MEMBER") {
		checkProblemTypeExpression(
			typeMember.value,
			typeMember.value ?? typeMember,
			model,
			requireUriLike,
			false,
			0,
		);
		return;
	}
	if (typeMember.kind === "JS_SHORTHAND_PROPERTY_OBJECT_MEMBER") {
		const initializer = resolveConstIdentifierInitializer(
			typeMember.name,
			model,
		);
		if (initializer) {
			checkProblemTypeExpression(
				initializer,
				typeMember,
				model,
				requireUriLike,
				true,
				1,
			);
		}
	}
}

function checkProblemDetailsClass(
	node: JsClassDeclaration | JsClassExpression,
	model: SemanticModel | undefined,
) {
	if (
		identifierExpressionName(node.extendsClause?.superClass) !==
		"ProblemDetailsError"
	) {
		return;
	}
	for (const member of node.members) {
		if (
			member.kind === "JS_PROPERTY_CLASS_MEMBER" &&
			classMemberKey(member) === "type" &&
			member.value?.expression
		) {
			checkProblemTypeExpression(
				member.value.expression,
				member.value.expression,
				model,
				false,
				false,
				0,
			);
		}
	}
}

export const noAboutBlankProblemType = defineRule({
	query: ast(
		"JS_STRING_LITERAL_EXPRESSION",
		"JS_TEMPLATE_EXPRESSION",
		"TS_STRING_LITERAL_TYPE",
	),
	run(node, context) {
		if (isExcludedSource(context.filePath)) return;
		const text = literalText(node);
		if (text === undefined || !PROHIBITED_URI_PATTERN.test(text.trim())) return;
		registerDiagnostic(node, "error", ABOUT_BLANK_DIAGNOSTIC_MESSAGE);
	},
});

export const requireProblemDetailsTypeUri = defineRule({
	query: semantic(
		"JS_OBJECT_EXPRESSION",
		"JS_CLASS_DECLARATION",
		"JS_CLASS_EXPRESSION",
	),
	run(node, context) {
		if (isExcludedSource(context.filePath)) return;
		if (node.kind === "JS_OBJECT_EXPRESSION") {
			checkProblemDetailsObject(node, context.model);
			return;
		}
		checkProblemDetailsClass(node, context.model);
	},
});
