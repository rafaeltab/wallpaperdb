// User-facing text lives in each capability's messages.ts. This rule reports
// such text anywhere else in capability code. Mutation testing does not mutate
// those files, so wording never becomes a surviving mutant.
import {
	type AnyJsAstNode,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import { decodeEscapes, stringValue } from "./syntax.ts";

// Two words in a row, at least one of them written out. A template's insertion
// counts as the other, and so do "a", "A" and "I".
const insertion = "\0";
const written = "[A-Za-z]{2,}";
const word = `(?:${written}|\\b[aAI]\\b|${insertion})`;
const prose = new RegExp(
	`(?:${written}[,.:;!?]?\\s+${word}|${word}[,.:;!?]?\\s+${written})`,
);

function literalText(node: AnyJsAstNode) {
	if (node.kind === "JS_STRING_LITERAL_EXPRESSION")
		return node.valueToken ? stringValue(node.valueToken) : "";
	if (node.kind !== "JS_TEMPLATE_EXPRESSION" || node.tag) return "";
	return node.elements
		.map((element) =>
			element.kind === "JS_TEMPLATE_CHUNK_ELEMENT"
				? decodeEscapes(element.text)
				: insertion,
		)
		.join("");
}

// What may stand between a literal and the call it is passed to. A function
// may not: text inside a wrapped function is not an argument of the wrapper.
const passedThrough = new Set([
	"JS_CALL_ARGUMENT_LIST",
	"JS_CALL_ARGUMENTS",
	"JS_OBJECT_EXPRESSION",
	"JS_OBJECT_MEMBER_LIST",
	"JS_PROPERTY_OBJECT_MEMBER",
	"JS_PARENTHESIZED_EXPRESSION",
	"JS_CONDITIONAL_EXPRESSION",
	"JS_LOGICAL_EXPRESSION",
	"JS_BINARY_EXPRESSION",
]);

/** The call or constructor this literal is an argument of, if any. */
function receivingCall(literal: AnyJsAstNode) {
	let node = literal.parent;
	while (node && passedThrough.has(node.kind)) node = node.parent;
	return node?.kind === "JS_CALL_EXPRESSION" ||
		node?.kind === "JS_NEW_EXPRESSION"
		? node
		: undefined;
}

// `Context.Service<Self, Api>()("key")` names the service in its second call.
const calleeName = (callee: AnyJsAstNode | undefined) =>
	(callee?.kind === "JS_CALL_EXPRESSION" ? callee.callee : callee)?.text.trim();

// Error messages, log messages and annotations, and the names the mutation
// name ignorer skips (packages/mutation-testing/src/name-ignorer.ts).
const exempt = [
	// An Error class, bare or namespaced; not a function such as Effect.mapError.
	/(?:^|\.)(?:[A-Z]\w*)?Error$/,
	/^Effect\.(log\w*|annotateLogs|annotateCurrentSpan|annotateSpans|withSpan|fn)$/,
	/^Metric\.(counter|gauge|frequency|histogram|summary|summaryWithTimestamp|timer)$/,
	/^count$/,
	/^Context\.Service$/,
];

export const noProseOutsideMessages = defineRule({
	query: ast("JS_STRING_LITERAL_EXPRESSION", "JS_TEMPLATE_EXPRESSION"),
	run(literal) {
		if (!prose.test(literalText(literal))) return;
		const name = calleeName(receivingCall(literal)?.callee) ?? "";
		if (exempt.some((pattern) => pattern.test(name))) return;
		registerDiagnostic(
			literal,
			"warning",
			"noProseOutsideMessages: Two words in a row read as user-facing text, which belongs in this capability's messages.ts. Move it there and use it from here.",
		);
	},
});
