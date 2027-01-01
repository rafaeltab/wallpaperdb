import {
	type AnyJsClassMember,
	type AnyJsClassMemberName,
	type AnyJsExpression,
	type JsClassDeclaration,
	type JsClassExportDefaultDeclaration,
	type JsClassExpression,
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
import { isBackendCapabilityOrDrivenAdapter } from "./backend-effect-scope.ts";

const DIAGNOSTIC_MESSAGE =
	"noPlainError: Plain `Error` construction is forbidden in backend capabilities and adapters. Represent technical failures with application-owned tagged errors (`Data.TaggedError` or `Schema.TaggedError`) in Effect's typed error channel, or—only when an external library or Node stream contract strictly requires a plain `Error`—add a narrow `// biome-ignore lint/plugin/noPlainError: <reason>` suppression.";

const UNTAGGED_SUBCLASS_MESSAGE =
	"noPlainError: Untagged `Error` subclasses are forbidden in backend capabilities and adapters. Represent technical failures with application-owned tagged errors (`Data.TaggedError` or `Schema.TaggedError`) in Effect's typed error channel, declare a `readonly _tag` property in Effect-free workers, or—only when an external contract strictly requires an untagged `Error` subclass—add a narrow `// biome-ignore lint/plugin/noPlainError: <reason>` suppression.";

type ClassNode =
	| JsClassDeclaration
	| JsClassExportDefaultDeclaration
	| JsClassExpression;

function isPlainErrorCallee(callee: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(callee);
	if (identifierExpressionName(unwrapped) === "Error") return true;
	const member = memberTargetAndProperty(unwrapped);
	return member?.object === "globalThis" && member.property === "Error";
}

function classMemberName(name: AnyJsClassMemberName | undefined) {
	if (name?.kind === "JS_LITERAL_MEMBER_NAME") {
		return unquoteStringToken(name.value) ?? name.value;
	}
	if (name?.kind === "JS_COMPUTED_MEMBER_NAME") {
		const expr = unwrapExpression(name.expression);
		if (expr?.kind === "JS_STRING_LITERAL_EXPRESSION") {
			return unquoteStringToken(expr.valueToken);
		}
	}
	return undefined;
}

function isReadonlyTagProperty(member: AnyJsClassMember) {
	if (member.kind !== "JS_PROPERTY_CLASS_MEMBER") return false;
	if (classMemberName(member.name) !== "_tag") return false;
	if (member.propertyAnnotation?.kind === "TS_OPTIONAL_PROPERTY_ANNOTATION") {
		return false;
	}
	let isReadonly = false;
	for (const modifier of member.modifiers) {
		if (modifier.kind === "TS_READONLY_MODIFIER") {
			isReadonly = true;
		} else if (modifier.kind === "JS_STATIC_MODIFIER") {
			return false;
		} else if (
			modifier.kind === "TS_ACCESSIBILITY_MODIFIER" &&
			modifier.modifierToken !== "public"
		) {
			return false;
		}
	}
	return isReadonly;
}

function hasReadonlyTagProperty(node: ClassNode) {
	return node.members.some(isReadonlyTagProperty);
}

export const noPlainError = defineRule({
	query: ast(
		"JS_NEW_EXPRESSION",
		"JS_CALL_EXPRESSION",
		"JS_CLASS_DECLARATION",
		"JS_CLASS_EXPORT_DEFAULT_DECLARATION",
		"JS_CLASS_EXPRESSION",
	),
	run(node, context) {
		if (!isBackendCapabilityOrDrivenAdapter(context.filePath)) return;
		if (
			node.kind === "JS_NEW_EXPRESSION" ||
			node.kind === "JS_CALL_EXPRESSION"
		) {
			if (!isPlainErrorCallee(node.callee)) return;
			registerDiagnostic(node, "error", DIAGNOSTIC_MESSAGE);
			return;
		}
		if (!isPlainErrorCallee(node.extendsClause?.superClass)) return;
		if (hasReadonlyTagProperty(node)) return;
		registerDiagnostic(node, "error", UNTAGGED_SUBCLASS_MESSAGE);
	},
});
