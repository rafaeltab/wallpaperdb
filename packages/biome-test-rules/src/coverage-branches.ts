import {
	type AnyJsExpression,
	type AnyJsAstNode,
	type JsConditionalExpression,
	type JsVariableDeclarator,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";

function unwrapParentheses(expression: AnyJsExpression | undefined) {
	while (expression) {
		if (expression.kind !== "JS_PARENTHESIZED_EXPRESSION") return expression;
		expression = expression.expression;
	}
	return undefined;
}

function conditionalInitializer(declarator: JsVariableDeclarator | undefined) {
	const initializer = unwrapParentheses(declarator?.initializer?.expression);
	return initializer?.kind === "JS_CONDITIONAL_EXPRESSION"
		? initializer
		: undefined;
}

function hasMixedAwait(initializer: JsConditionalExpression | undefined) {
	if (!initializer) return false;
	const consequent = unwrapParentheses(initializer.consequent);
	const alternate = unwrapParentheses(initializer.alternate);
	return (
		!!consequent &&
		!!alternate &&
		(consequent.kind === "JS_AWAIT_EXPRESSION") !==
			(alternate.kind === "JS_AWAIT_EXPRESSION")
	);
}

function isMixedAwaitGuard(guard: AnyJsAstNode, previous: AnyJsAstNode) {
	if (guard.kind !== "JS_IF_STATEMENT" || guard.elseClause) return false;
	if (previous.kind !== "JS_VARIABLE_STATEMENT") return false;
	// Only the last initializer immediately precedes the guard.
	const declarator = previous.declaration?.declarators.at(-1);
	return hasMixedAwait(conditionalInitializer(declarator));
}

function suspensionKind(expression: AnyJsExpression | undefined) {
	if (expression?.kind === "JS_AWAIT_EXPRESSION") return "await";
	if (isDelegatedYield(expression)) return "yield*";
	return undefined;
}

function isDelegatedYield(expression: AnyJsExpression | undefined) {
	return (
		expression?.kind === "JS_YIELD_EXPRESSION" &&
		!!expression.argument?.starToken
	);
}

function hasSplitSuspension(initializer: JsConditionalExpression) {
	const consequent = suspensionKind(unwrapParentheses(initializer.consequent));
	const alternate = suspensionKind(unwrapParentheses(initializer.alternate));
	return consequent !== undefined && consequent === alternate;
}

export const noMixedAwaitBeforeImplicitElse = defineRule({
	query: ast("JS_STATEMENT_LIST", "JS_MODULE_ITEM_LIST"),
	run(list) {
		const statements = list.children();
		for (let index = 1; index < statements.length; index++) {
			const guard = statements[index];
			if (isMixedAwaitGuard(guard, statements[index - 1]))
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
		const initializer = conditionalInitializer(declarator);
		if (initializer && hasSplitSuspension(initializer))
			registerDiagnostic(
				initializer,
				"warning",
				"noSplitSuspensionInInitializer: V8 coverage may undercount code after this ternary. Move the shared await or yield* outside the ternary.",
			);
	},
});
