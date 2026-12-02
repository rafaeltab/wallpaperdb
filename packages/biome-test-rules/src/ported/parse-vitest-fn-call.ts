interface ResolvedName {
	local: string;
	original: string | null;
	type: string;
}
interface ParsedHead {
	name: string;
	head: ResolvedName & { node: SyntaxNode };
	members: SyntaxNode[];
}
interface ParsedCall extends ParsedHead {
	type: string;
	matcher?: SyntaxNode;
	expectApiName?: string | null;
	expectCall?: SyntaxNode | null;
	args?: SyntaxNode[];
	modifiers?: SyntaxNode[];
}
interface ExpectChain {
	kind: string;
	member: SyntaxNode;
	callExpression: SyntaxNode | null;
}
import type { SyntaxNode, Context } from "../contracts.ts";
// Adapted from @vitest/eslint-plugin 1.6.27, commit aad57d121647efe764463c37414a8cd67ec9cf92.
// MIT; see ../../UPSTREAM-LICENSE.txt. Biome supplies syntax/scope and diagnostics.
import { AST_NODE_TYPES } from "./utils.ts";
import {
	DescribeAlias,
	HookName,
	ModifierName,
	TestCaseName,
} from "./types.ts";
import { ValidVitestFnCallChains } from "./valid-vitest-fn-call-chains.ts";
import { getAccessorValue, isSupportedAccessor } from "./utils.ts";
import { getScope, resolveScope } from "../scope.ts";
export const isTypeOfVitestFnCall = (
	node: SyntaxNode,
	context: Context,
	types: string[],
) => {
	const vitestFnCall = parseVitestFnCall(node, context);
	return vitestFnCall !== null && types.includes(vitestFnCall.type);
};
export const parseVitestFnCall = (node: SyntaxNode, context: Context) => {
	const vitestFnCall = parseVitestFnCallWithReason(node, context);
	if (typeof vitestFnCall === "string") return null;
	return vitestFnCall;
};
const parseVitestFnCallCache = new WeakMap<
	SyntaxNode,
	ParsedCall | string | null
>();
export const parseVitestFnCallWithReason = (
	node: SyntaxNode,
	context: Context,
): ParsedCall | string | null => {
	let parsedVitestFnCall = parseVitestFnCallCache.get(node);
	if (parsedVitestFnCall) return parsedVitestFnCall;
	parsedVitestFnCall = parseVitestFnCallWithReasonInner(node, context);
	parseVitestFnCallCache.set(node, parsedVitestFnCall);
	return parsedVitestFnCall;
};
const functionTypes = new Map([
	...Object.keys(HookName).map((name) => [name, "hook"] as const),
	...Object.keys(TestCaseName).map((name) => [name, "test"] as const),
	...Object.keys(DescribeAlias).map((name) => [name, "describe"] as const),
	["expect", "expect"],
	["expectTypeOf", "expectTypeOf"],
	["vi", "vi"],
	["vitest", "vi"],
] as const);

const determineVitestFnType = (name: string) =>
	functionTypes.get(name) ?? "unknown";
const hasInvalidExpectChain = (chains: ExpectChain[], matcherIndex: number) => {
	const modifierChains =
		matcherIndex === -1 ? chains : chains.slice(0, matcherIndex);
	if (
		modifierChains.some(
			(chain) =>
				chain.kind === "unknown" ||
				(!["expect-api", "matcher"].includes(chain.kind) &&
					chain.callExpression),
		)
	)
		return true;
	const modifierNames = modifierChains
		.filter((chain) => chain.kind === "modifier")
		.map((chain) => getAccessorValue(chain.member));
	if (
		modifierNames.filter((name: string) => name === ModifierName.not).length > 1
	)
		return true;
	const promiseModifierNames = modifierNames.filter((name: string) =>
		promiseExpectModifiers.has(name),
	);
	if (promiseModifierNames.length > 1) return true;
	return !chains
		.slice(matcherIndex + 1)
		.every(
			(chain) =>
				chain.kind !== "unknown" &&
				(chain.kind === "expect-api" ||
					chain.kind === "matcher" ||
					!chain.callExpression),
		);
};
const chaiLanguageChainProperties = new Set([
	"also",
	"and",
	"at",
	"be",
	"been",
	"but",
	"does",
	"has",
	"have",
	"is",
	"itself",
	"of",
	"same",
	"still",
	"that",
	"to",
	"which",
	"with",
]);
const chaiFlagChainProperties = new Set([
	"all",
	"any",
	"deep",
	"nested",
	"ordered",
	"own",
]);
const chaiDualRoleChainProperties = new Set([
	"a",
	"an",
	"contain",
	"contains",
	"include",
	"includes",
	"length",
	"lengthOf",
	"respondTo",
]);
const chaiChainableProperties = new Set([
	...chaiLanguageChainProperties,
	...chaiFlagChainProperties,
	...chaiDualRoleChainProperties,
]);
const expectModifiers = new Set([
	ModifierName.not,
	ModifierName.rejects,
	ModifierName.resolves,
]);
const staticCalledMembers = new Map([
	["element", "expect-api"],
	["poll", "expect-api"],
	["soft", "expect-api"],
	// expect.any is an asymmetric factory. Uncalled .any is a Chai flag.
	["any", "matcher"],
]);
const uncalledMembers = new Map([
	...Array.from(expectModifiers, (name) => [name, "modifier"] as const),
	...Array.from(
		chaiChainableProperties,
		(name) => [name, "language-chain"] as const,
	),
]);
const promiseExpectModifiers = new Set([
	ModifierName.rejects,
	ModifierName.resolves,
]);
const expectTypeOfModifiers = new Set([
	ModifierName.not,
	ModifierName.resolves,
	ModifierName.returns,
	ModifierName.branded,
	ModifierName.asserts,
	ModifierName.constructorParameters,
	ModifierName.parameters,
	ModifierName.thisParameter,
	ModifierName.guards,
	ModifierName.instance,
	ModifierName.items,
]);
const getCallExpression = (member: SyntaxNode) =>
	member.parent?.type === AST_NODE_TYPES.MemberExpression &&
	member.parent.parent?.type === AST_NODE_TYPES.CallExpression &&
	member.parent.parent.callee === member.parent
		? member.parent.parent
		: null;
function calledMemberKind(name: string, isStatic: boolean) {
	const staticKind = isStatic ? staticCalledMembers.get(name) : undefined;
	return (
		staticKind ?? (isCalledLanguageMember(name) ? "language-chain" : "matcher")
	);
}

function isCalledLanguageMember(name: string) {
	return (
		expectModifiers.has(name) ||
		(chaiChainableProperties.has(name) &&
			!chaiDualRoleChainProperties.has(name))
	);
}

function uncalledMemberKind(name: string, isStatic: boolean) {
	if (isStatic && name === "assert") return "expect-api";
	return uncalledMembers.get(name) ?? "unknown";
}

const classifyExpectChain = (
	member: SyntaxNode,
	isStatic: boolean,
): ExpectChain => {
	const name = getAccessorValue(member);
	const callExpression = getCallExpression(member);
	const kind = callExpression
		? calledMemberKind(name, isStatic)
		: uncalledMemberKind(name, isStatic);
	return { kind, member, callExpression };
};
function isInteriorAssertionCall(
	node: SyntaxNode,
	topMostCallExpression: SyntaxNode,
) {
	return (
		node.parent?.type === AST_NODE_TYPES.MemberExpression &&
		topMostCallExpression !== node
	);
}

function missingMatcherReason(node: SyntaxNode) {
	return node.parent?.type === AST_NODE_TYPES.MemberExpression
		? "matcher-not-called"
		: "matcher-not-found";
}

function assertionHeadCall(head: ParsedHead["head"]) {
	const parent = head.node.parent;
	return parent?.type === AST_NODE_TYPES.CallExpression ? parent : null;
}

const parseExpectCallExpression = (
	node: SyntaxNode,
	topMostCallExpression: SyntaxNode,
	typeLessParsedVitestFnCall: ParsedHead,
) => {
	const chains = assertionMembers(typeLessParsedVitestFnCall);
	const matcherIndex = chains.findIndex((chain) => chain.kind === "matcher");
	if (isInteriorAssertionCall(node, topMostCallExpression)) return null;
	if (hasInvalidExpectChain(chains, matcherIndex)) return "modifier-unknown";
	if (matcherIndex === -1) return missingMatcherReason(node);
	return parsedRuntimeAssertion(
		typeLessParsedVitestFnCall,
		chains,
		matcherIndex,
	);
};

function assertionMembers(head: ParsedHead) {
	const isStatic =
		head.head.node.parent?.type === AST_NODE_TYPES.MemberExpression;
	return head.members.map((member, index) =>
		classifyExpectChain(member, index === 0 && isStatic),
	);
}

function parsedRuntimeAssertion(
	typeLessParsedVitestFnCall: ParsedHead,
	chains: ExpectChain[],
	matcherIndex: number,
) {
	const modifierChains = chains.slice(0, matcherIndex);
	const matcher = chains[matcherIndex];
	const expectApi = chains.find((chain) => chain.kind === "expect-api");
	return {
		...typeLessParsedVitestFnCall,
		type: "expect",
		members: typeLessParsedVitestFnCall.members.slice(0, matcherIndex + 1),
		matcher: matcher.member,
		expectApiName: expectApi ? getAccessorValue(expectApi.member) : null,
		expectCall:
			expectApi?.callExpression ??
			assertionHeadCall(typeLessParsedVitestFnCall.head),
		args: matcher.callExpression ? matcher.callExpression.arguments : [],
		modifiers: modifierChains
			.filter((chain) => chain.kind === "modifier")
			.map((chain) => chain.member),
	};
}

function splitTypeAssertionMembers(members: SyntaxNode[]) {
	const modifiers: SyntaxNode[] = [];
	for (const member of members) {
		const call = getCallExpression(member);
		if (call) return { modifiers, matcher: { member, call } };
		modifiers.push(member);
	}
	return { modifiers, matcher: null };
}

function hasInvalidTypeModifiers(
	modifiers: SyntaxNode[],
	matcher: SyntaxNode | undefined,
) {
	const names = modifiers.map(getAccessorValue);
	return (
		names.some((name) => !expectTypeOfModifiers.has(name)) ||
		names.filter((name) => name === ModifierName.not).length > 1 ||
		(!!matcher && expectTypeOfModifiers.has(getAccessorValue(matcher)))
	);
}

const parseExpectTypeOfCallExpression = (
	node: SyntaxNode,
	topMostCallExpression: SyntaxNode,
	head: ParsedHead,
) => {
	if (isInteriorAssertionCall(node, topMostCallExpression)) return null;
	const { modifiers, matcher } = splitTypeAssertionMembers(head.members);
	if (hasInvalidTypeModifiers(modifiers, matcher?.member))
		return "modifier-unknown";
	if (!matcher) return missingMatcherReason(node);
	return {
		...head,
		type: "expectTypeOf",
		matcher: matcher.member,
		expectApiName: null,
		expectCall: assertionHeadCall(head.head),
		args: matcher.call.arguments,
		modifiers,
	};
};
export const findTopMostCallExpression = (node: SyntaxNode) => {
	let topMostCallExpression = node;
	let { parent } = node;
	while (parent) {
		if (parent.type === AST_NODE_TYPES.CallExpression) {
			topMostCallExpression = parent;
			parent = parent.parent;
			continue;
		}
		if (parent.type !== AST_NODE_TYPES.MemberExpression) break;
		parent = parent.parent;
	}
	return topMostCallExpression;
};
function isValidInvocation(callee: SyntaxNode, lastLink: string) {
	if (callee.type === AST_NODE_TYPES.TaggedTemplateExpression)
		return lastLink === "each";
	return lastLink !== "each" || callee.type === AST_NODE_TYPES.CallExpression;
}

const unlistedFnNames = new Set(["vi", "vitest", "expect", "expectTypeOf"]);

function isKnownVitestChain(
	name: string,
	resolved: ResolvedName,
	rest: SyntaxNode[],
) {
	const links = [name, ...rest.map(getAccessorValue)];
	return (
		resolved.type === "testContext" ||
		unlistedFnNames.has(name) ||
		ValidVitestFnCallChains.has(links.join("."))
	);
}

function parseCallHead(
	node: SyntaxNode,
	context: Context,
	chain: SyntaxNode[],
): ParsedHead | null {
	const [first, ...rest] = chain;
	const lastLink = getAccessorValue(chain[chain.length - 1]);
	if (!isValidInvocation(node.callee, lastLink)) return null;
	const resolved = resolveVitestFn(context, node, getAccessorValue(first));
	if (!resolved) return null;
	const name = resolved.original ?? resolved.local;
	if (!isKnownVitestChain(name, resolved, rest)) return null;
	return { name, head: { ...resolved, node: first }, members: rest };
}

function isCompleteCallChain(node: SyntaxNode, chain: SyntaxNode[]) {
	const parentType = node.parent?.type;
	return (
		parentType !== AST_NODE_TYPES.CallExpression &&
		parentType !== AST_NODE_TYPES.MemberExpression &&
		chain
			.slice(0, -1)
			.every((link) => link.parent?.type === AST_NODE_TYPES.MemberExpression)
	);
}

const parseVitestFnCallWithReasonInner = (
	node: SyntaxNode,
	context: Context,
) => {
	const chain = getNodeChain(node);
	if (!chain?.length) return null;
	const head = parseCallHead(node, context, chain);
	if (!head) return null;
	const type = determineVitestFnType(head.name);
	return parseCallByType(type, node, head, chain);
};

function parseCallByType(
	type: string,
	node: SyntaxNode,
	head: ParsedHead,
	chain: SyntaxNode[],
) {
	if (type === "expect")
		return parseExpectCallExpression(
			node,
			findTopMostCallExpression(node),
			head,
		);
	if (type === "expectTypeOf")
		return parseExpectTypeOfCallExpression(
			node,
			findTopMostCallExpression(node),
			head,
		);
	return isCompleteCallChain(node, chain) ? { ...head, type } : null;
}

const joinChains = (a: SyntaxNode[] | null, b: SyntaxNode[] | null) =>
	a && b ? [...a, ...b] : null;
export function getNodeChain(node: SyntaxNode): SyntaxNode[] | null {
	if (isSupportedAccessor(node)) return [node];
	switch (node.type) {
		case AST_NODE_TYPES.TaggedTemplateExpression:
			return getNodeChain(node.tag);
		case AST_NODE_TYPES.MemberExpression:
			return joinChains(getNodeChain(node.object), getNodeChain(node.property));
		case AST_NODE_TYPES.CallExpression:
			return getNodeChain(node.callee);
	}
	return null;
}
function matchesVitestImport(context: Context, source: string) {
	const vitestImports = context.settings.vitest?.vitestImports ?? [];
	return (
		source === "vitest" ||
		vitestImports.some((name) =>
			name instanceof RegExp ? name.test(source) : source === name,
		)
	);
}

const resolveVitestFn = (
	context: Context,
	node: SyntaxNode,
	identifier: string,
) => {
	const scope = getScope(context, node);
	const maybeImport = resolveScope(scope, identifier);
	if (maybeImport === "local") return null;
	if (maybeImport === "testContext")
		return {
			local: identifier,
			original: null,
			type: "testContext",
		};
	if (maybeImport) {
		if (matchesVitestImport(context, maybeImport.source)) {
			return {
				original: maybeImport.imported,
				local: maybeImport.local,
				type: "import",
			};
		}
		return null;
	}
	return {
		original: resolvePossibleAliasedGlobal(identifier, context),
		local: identifier,
		type: "global",
	};
};
const resolvePossibleAliasedGlobal = (global: string, context: Context) => {
	const globalAliases = context.settings.vitest?.globalAliases ?? {};
	const alias = Object.entries(globalAliases).find(([_, aliases]) =>
		aliases.includes(global),
	);
	if (alias) return alias[0];
	return null;
};
