import {
	type JsStringLiteralExpression,
	type JsTemplateExpression,
	type TsStringLiteralType,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import { stringValue } from "./syntax.ts";

const EXCLUDED_SOURCE_PATTERN =
	/(?:^|\/)(?:packages\/(?:crap-typescript-core|istanbul-lib-coverage|factory-frontend|[^/]*test-fixtures)\/src\/|apps\/(?:web|web-e2e)\/)/;

const PROHIBITED_URI_PATTERN = /^about:blank$/i;

const DIAGNOSTIC_MESSAGE =
	"noAboutBlankProblemType: RFC 9457 Problem Details type URIs must not use `about:blank`. Use an explicit, stable problem-type URI (such as `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md`), or—only for a verified non-Problem-Details exception—add a narrow `// biome-ignore lint/plugin/noAboutBlankProblemType: <reason>` suppression.";

function isExcludedSource(filePath: string) {
	return EXCLUDED_SOURCE_PATTERN.test(filePath.replaceAll("\\", "/"));
}

function decodeQuotedLiteral(token: string | undefined) {
	if (!token || token.length < 2) return undefined;
	return stringValue(token);
}

function staticTemplateText(node: JsTemplateExpression) {
	if (node.tag) return undefined;
	let value = "";
	for (const element of node.elements) {
		if (element.kind !== "JS_TEMPLATE_CHUNK_ELEMENT") return undefined;
		value += element.templateChunkToken ?? "";
	}
	return value;
}

function literalText(
	node: JsStringLiteralExpression | JsTemplateExpression | TsStringLiteralType,
) {
	switch (node.kind) {
		case "JS_STRING_LITERAL_EXPRESSION":
			return decodeQuotedLiteral(node.valueToken);
		case "TS_STRING_LITERAL_TYPE":
			return decodeQuotedLiteral(node.literalToken);
		case "JS_TEMPLATE_EXPRESSION":
			return staticTemplateText(node);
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
		registerDiagnostic(node, "error", DIAGNOSTIC_MESSAGE);
	},
});
