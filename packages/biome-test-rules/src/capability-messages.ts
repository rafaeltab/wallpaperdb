// User-facing text lives in each capability's messages.ts, which mutation
// testing does not mutate. This rule reports such text anywhere else in
// capability code, so wording never becomes a surviving mutant.
import {
	type AnyJsAstNode,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import { stringValue } from "./syntax.ts";

// Two words in a row. A template's insertion counts as a word, and so do "a", "A" and "I".
const word = "(?:[A-Za-z]{2,}|\\b[aAI]\\b)";
const prose = new RegExp(`${word}[,.:;!?]?\\s+${word}`);

function literalText(node: AnyJsAstNode) {
	if (node.kind === "JS_STRING_LITERAL_EXPRESSION")
		return node.valueToken ? stringValue(node.valueToken) : "";
	if (node.kind !== "JS_TEMPLATE_EXPRESSION" || node.tag) return "";
	return node.elements
		.map((element) =>
			element.kind === "JS_TEMPLATE_CHUNK_ELEMENT" ? element.text : "value",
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
	/^Effect\.(log\w*|annotateLogs|withSpan|fn)$/,
	/^Metric\.(counter|gauge|frequency|histogram|summary|summaryWithTimestamp|timer)$/,
	/^count$/,
	/^Context\.Service$/,
];

// Factory's capability code is not mutation-tested, so its text stays put.
const factory = /(?:^|\/)apps\/factory\//;

export const noProseOutsideMessages = defineRule({
	query: ast("JS_STRING_LITERAL_EXPRESSION", "JS_TEMPLATE_EXPRESSION"),
	run(literal, context) {
		if (factory.test(context.filePath.replaceAll("\\", "/"))) return;
		if (!prose.test(literalText(literal))) return;
		const name = calleeName(receivingCall(literal)?.callee) ?? "";
		if (exempt.some((pattern) => pattern.test(name))) return;
		registerDiagnostic(
			literal,
			"warning",
			"noProseOutsideMessages: User-facing text belongs in this capability's messages.ts, which mutation testing does not mutate. Move it there and use it from here.",
		);
	},
});
