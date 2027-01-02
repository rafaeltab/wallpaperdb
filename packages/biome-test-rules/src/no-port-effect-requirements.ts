import {
	type AnyJsAstNode,
	type AnyTsName,
	type AnyTsType,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import { isBackendCapabilityContract } from "./backend-effect-scope.ts";

const DIAGNOSTIC_MESSAGE =
	"noPortEffectRequirements: Port operations must not require Effect services in the `R` type parameter. Resolve implementation dependencies when building the Layer and omit the 3rd type argument (or use `never`), or—only for a genuine caller-managed requirement such as `Scope.Scope`—add a narrow `// biome-ignore lint/plugin/noPortEffectRequirements: <reason>` suppression.";

function unwrapParenthesizedType(typeNode: AnyTsType | undefined) {
	let current = typeNode;
	while (current?.kind === "TS_PARENTHESIZED_TYPE") {
		current = current.ty;
	}
	return current;
}

function isEffectTypeName(name: AnyTsName | undefined) {
	if (name?.kind === "JS_REFERENCE_IDENTIFIER") {
		return name.valueToken === "Effect";
	}
	if (name?.kind === "TS_QUALIFIED_NAME") {
		return (
			name.left?.kind === "JS_REFERENCE_IDENTIFIER" &&
			name.left.valueToken === "Effect" &&
			name.right?.kind === "JS_NAME" &&
			name.right.valueToken === "Effect"
		);
	}
	return false;
}

function isInsidePortType(node: AnyJsAstNode) {
	let current = node.parent;
	while (current) {
		if (
			current.kind === "TS_INTERFACE_DECLARATION" ||
			current.kind === "TS_TYPE_ALIAS_DECLARATION" ||
			current.kind === "TS_OBJECT_TYPE"
		) {
			return true;
		}
		current = current.parent;
	}
	return false;
}

export const noPortEffectRequirements = defineRule({
	query: ast("TS_REFERENCE_TYPE"),
	run(node, context) {
		if (!isBackendCapabilityContract(context.filePath)) return;
		if (!isEffectTypeName(node.name)) return;
		const typeArguments = node.typeArguments?.tsTypeArgumentList;
		if (!typeArguments || typeArguments.length < 3) return;
		const requirement = unwrapParenthesizedType(typeArguments[2]);
		if (!requirement || requirement.kind === "TS_NEVER_TYPE") return;
		if (!isInsidePortType(node)) return;
		registerDiagnostic(requirement, "error", DIAGNOSTIC_MESSAGE);
	},
});
