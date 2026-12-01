import {
	type AnyJsExpression,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";

function unwrapParentheses(expression: AnyJsExpression | undefined) {
	while (expression?.kind === "JS_PARENTHESIZED_EXPRESSION")
		expression = expression.expression;
	return expression;
}

export const noMixedAwaitBeforeImplicitElse = defineRule({
	query: ast("JS_STATEMENT_LIST", "JS_MODULE_ITEM_LIST"),
	run(list) {
		const statements = list.children();
		for (let index = 1; index < statements.length; index++) {
			const guard = statements[index];
			const previous = statements[index - 1];
			if (
				guard.kind !== "JS_IF_STATEMENT" ||
				guard.elseClause ||
				previous.kind !== "JS_VARIABLE_STATEMENT"
			)
				continue;

			// Only the last initializer immediately precedes the guard.
			const initializer = unwrapParentheses(
				previous.declaration?.declarators.at(-1)?.initializer?.expression,
			);
			if (initializer?.kind !== "JS_CONDITIONAL_EXPRESSION") continue;
			const consequent = unwrapParentheses(initializer.consequent);
			const alternate = unwrapParentheses(initializer.alternate);
			if (
				consequent &&
				alternate &&
				(consequent.kind === "JS_AWAIT_EXPRESSION") !==
					(alternate.kind === "JS_AWAIT_EXPRESSION")
			)
				registerDiagnostic(
					guard,
					"warning",
					"noMixedAwaitBeforeImplicitElse: V8 coverage may miscount the false path of this if after a ternary with await in only one arm. Give the if an explicit else.",
				);
		}
	},
});

export const noSplitSuspensionInInitializer = defineRule({
	query: ast("JS_VARIABLE_DECLARATOR"),
	run(declarator) {
		const initializer = unwrapParentheses(declarator.initializer?.expression);
		if (initializer?.kind !== "JS_CONDITIONAL_EXPRESSION") return;

		const consequent = unwrapParentheses(initializer.consequent);
		const alternate = unwrapParentheses(initializer.alternate);
		const bothAwaited =
			consequent?.kind === "JS_AWAIT_EXPRESSION" &&
			alternate?.kind === "JS_AWAIT_EXPRESSION";
		const bothDelegated =
			consequent?.kind === "JS_YIELD_EXPRESSION" &&
			consequent.argument?.starToken &&
			alternate?.kind === "JS_YIELD_EXPRESSION" &&
			alternate.argument?.starToken;
		if (bothAwaited || bothDelegated)
			registerDiagnostic(
				initializer,
				"warning",
				"noSplitSuspensionInInitializer: V8 coverage may undercount code after this ternary. Move the shared await or yield* outside the ternary.",
			);
	},
});
