import {
	type JsStringLiteralExpression,
	type JsTemplateExpression,
	type TsStringLiteralType,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import { stringValue } from "./syntax.ts";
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

const PROHIBITED_URI_PATTERN = /^about:blank$/i;

const DIAGNOSTIC_MESSAGE =
	"noAboutBlankProblemType: RFC 9457 Problem Details type URIs must not use `about:blank`. Use an explicit, stable problem-type URI (such as `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md`), or—only for a verified non-Problem-Details exception—add a narrow `// biome-ignore lint/plugin/noAboutBlankProblemType: <reason>` suppression.";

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
