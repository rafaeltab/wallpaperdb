import {
	type AnyJsCallArgument,
	type AnyJsExpression,
	type JsCallExpression,
	type JsTemplateExpression,
	ast,
	defineRule,
	registerDiagnostic,
} from "@biomejs/runtime/plugin";
import { memberTargetAndProperty, unwrapExpression } from "./ast-helpers.ts";
import { decodeEscapes, stringValue } from "./syntax.ts";

const TEST_FILE_PATTERN =
	/(?:^|\/)(?:test|tests|specs)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

const BACKEND_CAPABILITY_CONTRACT_PATTERNS = [
	{
		pattern:
			/(?:^|\/)apps\/(?!web(?:\/|$)|web-e2e(?:\/|$))([^/]+)\/src\/capabilities\/([^/]+)\/(contract\.ts|contract\/.+\.ts)$/,
		app: (match: RegExpExecArray) => match[1],
		capability: (match: RegExpExecArray) => match[2],
		relativePath: (match: RegExpExecArray) => match[3],
	},
	{
		pattern:
			/(?:^|\/)packages\/factory-capabilities\/src\/capabilities\/([^/]+)\/(contract\.ts|contract\/.+\.ts)$/,
		app: () => "factory",
		capability: (match: RegExpExecArray) => match[1],
		relativePath: (match: RegExpExecArray) => match[2],
	},
] as const;

const PASCAL_CASE_NAME = /^[A-Z][A-Za-z0-9]*$/;

interface CapabilityContractScope {
	readonly app: string;
	readonly capability: string;
}

function capabilityContractScope(
	filePath: string,
): CapabilityContractScope | undefined {
	const normalized = filePath.replaceAll("\\", "/");
	for (const entry of BACKEND_CAPABILITY_CONTRACT_PATTERNS) {
		const match = entry.pattern.exec(normalized);
		if (!match) continue;
		if (TEST_FILE_PATTERN.test(entry.relativePath(match))) return undefined;
		return { app: entry.app(match), capability: entry.capability(match) };
	}
	return undefined;
}

function isContextServiceMember(expression: AnyJsExpression | undefined) {
	const match = memberTargetAndProperty(unwrapExpression(expression));
	return match?.object === "Context" && match.property === "Service";
}

function staticTemplateValue(node: JsTemplateExpression) {
	if (node.tag) return undefined;
	let value = "";
	for (const element of node.elements) {
		if (element.kind !== "JS_TEMPLATE_CHUNK_ELEMENT") return undefined;
		value += decodeEscapes(element.templateChunkToken ?? "");
	}
	return value;
}

function staticKeyValue(arg: AnyJsCallArgument | undefined) {
	if (!arg || arg.kind === "JS_SPREAD") return undefined;
	const unwrapped = unwrapExpression(arg);
	if (!unwrapped) return undefined;
	if (unwrapped.kind === "JS_STRING_LITERAL_EXPRESSION") {
		return unwrapped.valueToken ? stringValue(unwrapped.valueToken) : undefined;
	}
	if (unwrapped.kind === "JS_TEMPLATE_EXPRESSION") {
		return staticTemplateValue(unwrapped);
	}
	return undefined;
}

function isValidServiceKey(key: string, scope: CapabilityContractScope) {
	const prefix = `wallpaperdb.${scope.app}.${scope.capability}.`;
	if (!key.startsWith(prefix)) return false;
	return PASCAL_CASE_NAME.test(key.slice(prefix.length));
}

function diagnosticMessage(scope: CapabilityContractScope) {
	return `requireContextServiceKey: \`Context.Service\` keys in capability contracts must be a string literal matching \`wallpaperdb.${scope.app}.${scope.capability}.<Name>\` with a PascalCase \`<Name>\` (for example \`wallpaperdb.${scope.app}.${scope.capability}.MyService\`).`;
}

function isCurriedServiceCall(callee: AnyJsExpression | undefined) {
	return (
		callee?.kind === "JS_CALL_EXPRESSION" &&
		isContextServiceMember(callee.callee)
	);
}

function serviceKeyCall(node: JsCallExpression) {
	const callee = unwrapExpression(node.callee);
	const args = node.arguments?.args ?? [];
	if (isCurriedServiceCall(callee)) return { firstArg: args[0] };
	if (isContextServiceMember(callee) && args.length > 0) {
		return { firstArg: args[0] };
	}
	return undefined;
}

export const requireContextServiceKey = defineRule({
	query: ast("JS_CALL_EXPRESSION"),
	run(node, context) {
		const scope = capabilityContractScope(context.filePath);
		if (!scope) return;
		const matched = serviceKeyCall(node);
		if (!matched) return;
		const key = staticKeyValue(matched.firstArg);
		if (key !== undefined && isValidServiceKey(key, scope)) return;
		registerDiagnostic(
			matched.firstArg ?? node,
			"error",
			diagnosticMessage(scope),
		);
	},
});
