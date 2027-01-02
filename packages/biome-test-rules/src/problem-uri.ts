import type {
	AnyJsAstNode,
	AnyJsExpression,
	JsBinaryExpression,
	JsReferenceIdentifier,
	JsStringLiteralExpression,
	JsTemplateExpression,
	SemanticModel,
	TsStringLiteralType,
} from "@biomejs/runtime/plugin";
import { unwrapExpression } from "./ast-helpers.ts";
import { stringValue } from "./syntax.ts";

export const PROHIBITED_URI_PATTERN = /^about:blank$/i;
const PROBLEM_URI_PREFIX =
	"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/";
const PROBLEM_URI_SUFFIX = ".md";
const STATIC_PROBLEM_URI_PATTERN =
	/^https:\/\/github\.com\/rafaeltab\/wallpaperdb\/blob\/main\/docs\/problems\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const DYNAMIC_SLUG_CHUNK_PATTERN = /^[a-z0-9-]*$/;
const URI_LIKE_PATTERN = /[:/]|(?:\.md$)/i;
export const MAX_ALIAS_DEPTH = 8;

export type UriPart =
	| { readonly kind: "static"; readonly value: string }
	| { readonly kind: "dynamic" };

export function decodeQuotedLiteral(token: string | undefined) {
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

export function literalText(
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

export function unwrapTypeWrappers(
	expression: AnyJsExpression | undefined,
): AnyJsExpression | undefined {
	let current = unwrapExpression(expression);
	while (
		current?.kind === "TS_AS_EXPRESSION" ||
		current?.kind === "TS_SATISFIES_EXPRESSION" ||
		current?.kind === "TS_NON_NULL_ASSERTION_EXPRESSION"
	) {
		current = unwrapExpression(current.expression);
	}
	return current;
}

function isConstDeclarator(node: AnyJsAstNode | undefined) {
	if (node?.kind !== "JS_VARIABLE_DECLARATOR") return false;
	const declaration = node.parent?.parent;
	return (
		declaration?.kind === "JS_VARIABLE_DECLARATION" &&
		declaration.kindToken === "const"
	);
}

export function resolveConstIdentifierInitializer(
	reference: JsReferenceIdentifier | undefined,
	model: SemanticModel | undefined,
): AnyJsExpression | undefined {
	if (!reference || !model) return undefined;
	const declarator = model.binding(reference)?.syntax().parent;
	if (
		!isConstDeclarator(declarator) ||
		declarator?.kind !== "JS_VARIABLE_DECLARATOR"
	) {
		return undefined;
	}
	return declarator.initializer?.expression;
}

function mergeStaticParts(parts: readonly UriPart[]): UriPart[] {
	const merged: UriPart[] = [];
	for (const part of parts) {
		const last = merged.at(-1);
		if (part.kind === "static" && last?.kind === "static") {
			merged[merged.length - 1] = {
				kind: "static",
				value: last.value + part.value,
			};
		} else {
			merged.push(part);
		}
	}
	return merged;
}

function evaluateTemplateParts(
	node: JsTemplateExpression,
	model: SemanticModel | undefined,
	depth: number,
): UriPart[] | undefined {
	if (node.tag) return undefined;
	const parts: UriPart[] = [];
	for (const element of node.elements) {
		if (element.kind === "JS_TEMPLATE_CHUNK_ELEMENT") {
			parts.push({ kind: "static", value: element.templateChunkToken ?? "" });
		} else if (element.kind === "JS_TEMPLATE_ELEMENT") {
			const evaluated = evaluateUriParts(element.expression, model, depth + 1);
			parts.push(...(evaluated ?? [{ kind: "dynamic" as const }]));
		}
	}
	return mergeStaticParts(parts);
}

function evaluateConcatParts(
	node: JsBinaryExpression,
	model: SemanticModel | undefined,
	depth: number,
): UriPart[] | undefined {
	const left = evaluateUriParts(node.left, model, depth + 1);
	const right = evaluateUriParts(node.right, model, depth + 1);
	if (!left && !right) return undefined;
	return mergeStaticParts([
		...(left ?? [{ kind: "dynamic" as const }]),
		...(right ?? [{ kind: "dynamic" as const }]),
	]);
}

export function evaluateUriParts(
	expression: AnyJsExpression | undefined,
	model: SemanticModel | undefined,
	depth: number,
): UriPart[] | undefined {
	if (depth > MAX_ALIAS_DEPTH) return undefined;
	const unwrapped = unwrapTypeWrappers(expression);
	if (!unwrapped) return undefined;

	if (unwrapped.kind === "JS_STRING_LITERAL_EXPRESSION") {
		const value = decodeQuotedLiteral(unwrapped.valueToken);
		return value === undefined ? undefined : [{ kind: "static", value }];
	}
	if (unwrapped.kind === "JS_TEMPLATE_EXPRESSION") {
		return evaluateTemplateParts(unwrapped, model, depth);
	}
	if (
		unwrapped.kind === "JS_BINARY_EXPRESSION" &&
		unwrapped.operatorToken === "+"
	) {
		return evaluateConcatParts(unwrapped, model, depth);
	}
	if (unwrapped.kind === "JS_IDENTIFIER_EXPRESSION") {
		const initializer = resolveConstIdentifierInitializer(
			unwrapped.name,
			model,
		);
		return initializer
			? evaluateUriParts(initializer, model, depth + 1)
			: undefined;
	}
	return undefined;
}

export function isDirectAboutBlankLiteral(
	expression: AnyJsExpression | undefined,
	model: SemanticModel | undefined,
	depth: number,
): boolean {
	if (depth > MAX_ALIAS_DEPTH) return false;
	const unwrapped = unwrapTypeWrappers(expression);
	if (!unwrapped) return false;
	if (
		unwrapped.kind === "JS_STRING_LITERAL_EXPRESSION" ||
		unwrapped.kind === "JS_TEMPLATE_EXPRESSION"
	) {
		const text = literalText(unwrapped);
		return text !== undefined && PROHIBITED_URI_PATTERN.test(text.trim());
	}
	if (unwrapped.kind === "JS_IDENTIFIER_EXPRESSION") {
		const initializer = resolveConstIdentifierInitializer(
			unwrapped.name,
			model,
		);
		return isDirectAboutBlankLiteral(initializer, model, depth + 1);
	}
	return false;
}

export function isUriLikeParts(parts: readonly UriPart[]): boolean {
	return parts.some(
		(part) => part.kind === "static" && URI_LIKE_PATTERN.test(part.value),
	);
}

function isValidDynamicSlugChunk(chunk: string): boolean {
	return DYNAMIC_SLUG_CHUNK_PATTERN.test(chunk) && !chunk.includes("--");
}

function isValidDynamicSlugChunks(
	parts: readonly UriPart[],
	leadingSlug: string,
	trailingSlug: string,
): boolean {
	if (
		!isValidDynamicSlugChunk(leadingSlug) ||
		leadingSlug.startsWith("-") ||
		!isValidDynamicSlugChunk(trailingSlug) ||
		trailingSlug.endsWith("-")
	) {
		return false;
	}
	for (let i = 1; i < parts.length - 1; i++) {
		const part = parts[i];
		if (part.kind === "static" && !isValidDynamicSlugChunk(part.value)) {
			return false;
		}
	}
	return true;
}

export function isValidProblemUriParts(parts: readonly UriPart[]): boolean {
	if (parts.length === 0) return false;
	if (parts.length === 1) {
		return (
			parts[0].kind === "static" &&
			STATIC_PROBLEM_URI_PATTERN.test(parts[0].value)
		);
	}
	const first = parts[0];
	const last = parts.at(-1);
	if (first.kind !== "static" || last?.kind !== "static") return false;
	if (
		!first.value.startsWith(PROBLEM_URI_PREFIX) ||
		!last.value.endsWith(PROBLEM_URI_SUFFIX)
	) {
		return false;
	}
	return isValidDynamicSlugChunks(
		parts,
		first.value.slice(PROBLEM_URI_PREFIX.length),
		last.value.slice(0, -PROBLEM_URI_SUFFIX.length),
	);
}
