import {
	type AnyJsExpression,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import {
	identifierExpressionName,
	memberTargetAndProperty,
	unwrapExpression,
} from "./ast-helpers.ts";
import { isBackendCapabilityOrDrivenAdapter } from "./backend-effect-scope.ts";

const DIAGNOSTIC_MESSAGE =
	"noPlainError: Plain `Error` construction is forbidden in backend capabilities and adapters. Represent technical failures with application-owned tagged errors (`Data.TaggedError` or `Schema.TaggedError`) in Effect's typed error channel, or—only when an external library or Node stream contract strictly requires a plain `Error`—add a narrow `// biome-ignore lint/plugin/noPlainError: <reason>` suppression.";

function isPlainErrorCallee(callee: AnyJsExpression | undefined) {
	const unwrapped = unwrapExpression(callee);
	if (identifierExpressionName(unwrapped) === "Error") return true;
	const member = memberTargetAndProperty(unwrapped);
	return member?.object === "globalThis" && member.property === "Error";
}

export const noPlainError = defineRule({
	query: ast("JS_NEW_EXPRESSION", "JS_CALL_EXPRESSION"),
	run(node, context) {
		if (!isBackendCapabilityOrDrivenAdapter(context.filePath)) return;
		if (!isPlainErrorCallee(node.callee)) return;
		registerDiagnostic(node, "error", DIAGNOSTIC_MESSAGE);
	},
});
