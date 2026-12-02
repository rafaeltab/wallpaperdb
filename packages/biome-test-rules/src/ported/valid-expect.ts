import type { SyntaxNode, Location, Report, Context } from "../contracts.ts";
// Adapted from @vitest/eslint-plugin 1.6.27, commit aad57d121647efe764463c37414a8cd67ec9cf92.
// MIT; see ../../UPSTREAM-LICENSE.txt. Biome supplies syntax/scope and diagnostics.
import { AST_NODE_TYPES } from "./utils.ts";
import {
	createEslintRule,
	getAccessorValue,
	isSupportedAccessor,
} from "./utils.ts";
import { parseVitestFnCallWithReason } from "./parse-vitest-fn-call.ts";
import { ModifierName } from "./types.ts";
const RULE_NAME = "valid-expect";
const defaultAsyncMatchers = ["toReject", "toResolve"];
function isPromiseCall(node: SyntaxNode) {
	return (
		node.type === AST_NODE_TYPES.CallExpression &&
		node.callee.type === AST_NODE_TYPES.MemberExpression &&
		isSupportedAccessor(node.callee.object, "Promise")
	);
}
const promiseArrayExceptionKey = ({ start, end }: Location) =>
	`${start.line}:${start.column}-${end.line}:${end.column}`;
const promiseChainMethods = new Set(["catch", "finally", "then"]);

function nextMatcherMember(node: SyntaxNode) {
	const member = node.parent;
	if (
		member?.type !== AST_NODE_TYPES.MemberExpression ||
		member.object !== node
	)
		return undefined;
	if (isMatcherAccessor(member.property)) return member;
	return undefined;
}

function isMatcherAccessor(property: SyntaxNode) {
	return (
		isSupportedAccessor(property) &&
		!promiseChainMethods.has(getAccessorValue(property))
	);
}

function callOfMatcherMember(member: SyntaxNode) {
	const call = member.parent;
	if (call?.type === AST_NODE_TYPES.CallExpression && call.callee === member)
		return call;
	return undefined;
}

const findTopMostMatcherCallExpression = (node: SyntaxNode) => {
	let topMost = node;
	let member = nextMatcherMember(node);
	while (member) {
		const call = callOfMatcherMember(member);
		if (call) topMost = call;
		member = nextMatcherMember(call ?? member);
	}
	return topMost;
};
function isPromiseContinuation(node: SyntaxNode) {
	if (node.type !== AST_NODE_TYPES.CallExpression) return false;
	const callee = node.callee;
	if (callee.type !== AST_NODE_TYPES.MemberExpression) return false;
	const { property } = callee;
	return (
		isSupportedAccessor(property) &&
		promiseChainMethods.has(getAccessorValue(property))
	);
}

function getParentIfThenified(node: SyntaxNode) {
	const continuation = node.parent?.parent;
	if (continuation?.parent && isPromiseContinuation(continuation))
		return getParentIfThenified(continuation);
	return node;
}

// Promise methods can receive assertions directly or inside an array.
function assertionContainer(node: SyntaxNode) {
	const parent = node.parent;
	if (!parent?.parent) return undefined;
	return parent.type === AST_NODE_TYPES.ArrayExpression
		? parent.parent
		: parent;
}

function findPromiseCallExpressionNode(node: SyntaxNode) {
	const call = assertionContainer(node);
	return call?.parent && isPromiseCall(call) ? call : null;
}
const isAcceptableReturnNode = (node: SyntaxNode, allowReturn: boolean) => {
	if (allowReturn && node.type === AST_NODE_TYPES.ReturnStatement) return true;
	if (node.type === AST_NODE_TYPES.ConditionalExpression && node.parent)
		return isAcceptableReturnNode(node.parent, allowReturn);
	return [
		AST_NODE_TYPES.ArrowFunctionExpression,
		AST_NODE_TYPES.AwaitExpression,
	].includes(node.type);
};
function topMostMemberExpression(node: SyntaxNode) {
	let member = node;
	for (let parent = member.parent; parent; parent = member.parent) {
		if (parent.type !== AST_NODE_TYPES.MemberExpression) break;
		member = parent;
	}
	return member;
}

function isModifier(node: SyntaxNode) {
	return (
		isSupportedAccessor(node) &&
		Object.hasOwn(ModifierName, getAccessorValue(node))
	);
}

const parseFailureMessages = new Map([
	["matcher-not-found", "matcherNotFound"],
	["matcher-not-called", "matcherNotCalled"],
	["modifier-unknown", "modifierUnknown"],
]);

function parseFailureTarget(node: SyntaxNode) {
	const parent = node.parent;
	return parent?.type === AST_NODE_TYPES.MemberExpression
		? topMostMemberExpression(parent).property
		: node;
}

function parseFailureMessage(reason: string, target: SyntaxNode) {
	if (reason === "matcher-not-called" && isModifier(target))
		return "matcherNotFound";
	return parseFailureMessages.get(reason);
}

function reportParseFailure(
	context: Context,
	node: SyntaxNode,
	reason: string,
) {
	const target = parseFailureTarget(node);
	const messageId = parseFailureMessage(reason, target);
	if (messageId) context.report({ messageId, node: target });
}

function reportMissingArguments(
	context: Context,
	expect: SyntaxNode,
	minArgs: number,
) {
	const column = expect.callee.loc.end.column;
	const line = expect.loc.start.line;
	context.report({
		messageId: "notEnoughArgs",
		data: { amount: minArgs, s: minArgs === 1 ? "" : "s" },
		node: expect,
		loc: { start: { column, line }, end: { column: column + 1, line } },
	});
}

function reportExcessArguments(
	context: Context,
	expect: SyntaxNode,
	maxArgs: number,
) {
	const { start } = expect.arguments[maxArgs].loc;
	const { end } = expect.arguments[expect.arguments.length - 1].loc;
	context.report({
		messageId: "tooManyArgs",
		data: { amount: maxArgs, s: maxArgs === 1 ? "" : "s" },
		node: expect,
		loc: { start, end: { column: end.column + 1, line: end.line } },
	});
}

function isMessageArgument(node: SyntaxNode) {
	return (
		node.type === AST_NODE_TYPES.TemplateLiteral ||
		(node.type === AST_NODE_TYPES.Literal && typeof node.value === "string")
	);
}

function allowsSecondArgument(
	args: SyntaxNode[],
	api: string | null | undefined,
) {
	if (args.length !== 2) return false;
	// poll and element accept options; expect accepts a literal message.
	return api === "poll" || api === "element" || isMessageArgument(args[1]);
}

function needsAwait(
	modifiers: SyntaxNode[] | undefined,
	matcher: SyntaxNode,
	asyncMatchers: string[],
) {
	return (
		modifiers?.some((modifier) => {
			const name = getAccessorValue(modifier);
			return name === ModifierName.resolves || name === ModifierName.rejects;
		}) || asyncMatchers.includes(getAccessorValue(matcher))
	);
}

function requireMatcher(matcher: SyntaxNode | undefined) {
	if (!matcher) throw new Error("Expected a parsed assertion matcher");
	return matcher;
}

function asyncAssertionCall(
	matcher: SyntaxNode | undefined,
	modifiers: SyntaxNode[] | undefined,
	asyncMatchers: string[],
) {
	const member = requireMatcher(matcher);
	const call = member.parent?.parent;
	if (call?.type !== AST_NODE_TYPES.CallExpression) return undefined;
	if (needsAwait(modifiers, member, asyncMatchers))
		return findTopMostMatcherCallExpression(call);
	return undefined;
}

function asyncAssertionReport(
	call: SyntaxNode,
	allowReturn: boolean,
): Report | undefined {
	const target = getParentIfThenified(call);
	const node = findPromiseCallExpressionNode(target) ?? target;
	if (!node.parent || isAcceptableReturnNode(node.parent, allowReturn))
		return undefined;
	return {
		messageId:
			node === target
				? "asyncMustBeAwaited"
				: "promisesWithAsyncAssertionsMustBeAwaited",
		node,
	};
}

export default createEslintRule({
	name: RULE_NAME,
	meta: {
		docs: {
			description: "enforce valid `expect()` usage",
			recommended: false,
		},
		messages: {
			tooManyArgs: "Expect takes at most {{ amount}} argument{{ s }}",
			notEnoughArgs: "Expect requires at least {{ amount }} argument{{ s }}",
			modifierUnknown: "Expect has an unknown modifier",
			matcherNotFound: "Expect must have a corresponding matcher call",
			matcherNotCalled: "Matchers must be called to assert",
			asyncMustBeAwaited: "Async assertions must be awaited{{ orReturned }}",
			promisesWithAsyncAssertionsMustBeAwaited:
				"Promises which return async assertions must be awaited{{ orReturned }}",
		},
		type: "suggestion",
		schema: [
			{
				type: "object",
				properties: {
					alwaysAwait: {
						description: "Require awaiting every async assertion.",
						type: "boolean",
					},
					asyncMatchers: {
						description: "Matchers that should be considered async assertions.",
						type: "array",
						items: { type: "string" },
					},
					minArgs: {
						description: "Minimum number of arguments allowed for `expect`.",
						type: "number",
						minimum: 1,
					},
					maxArgs: {
						description: "Maximum number of arguments allowed for `expect`.",
						type: "number",
						minimum: 1,
					},
				},
				additionalProperties: false,
			},
		],
		defaultOptions: [
			{
				alwaysAwait: false,
				asyncMatchers: defaultAsyncMatchers,
				minArgs: 1,
				maxArgs: 1,
			},
		],
	},
	create: (
		context,
		[
			{
				alwaysAwait,
				asyncMatchers = defaultAsyncMatchers,
				minArgs = 1,
				maxArgs = 1,
			},
		],
	) => {
		const arrayExceptions = new Set<string>();
		const descriptors: Report[] = [];
		function collectAsyncReport(call: SyntaxNode) {
			if (!call.parent) return;
			const report = asyncAssertionReport(call, !alwaysAwait);
			if (!report) return;

			// A promise combinator can contain several assertions. Report it once.
			const key = promiseArrayExceptionKey(report.node.loc);
			if (arrayExceptions.has(key)) return;
			descriptors.push(report);
			if (call.parent.type === AST_NODE_TYPES.ArrayExpression)
				arrayExceptions.add(key);
		}

		// The return value controls whether to continue with async validation.
		function shouldCheckAsyncAfterArguments(
			assertion: Exclude<
				ReturnType<typeof parseVitestFnCallWithReason>,
				string | null
			>,
		) {
			const expect = assertion.expectCall;
			if (!expect) return false;
			if (expect.arguments.length < minArgs)
				reportMissingArguments(context, expect, minArgs);
			if (expect.arguments.length > maxArgs) {
				if (allowsSecondArgument(expect.arguments, assertion.expectApiName))
					return false;
				reportExcessArguments(context, expect, maxArgs);
			}
			return true;
		}

		return {
			CallExpression(node) {
				const parsed = parseVitestFnCallWithReason(node, context);
				if (typeof parsed === "string") {
					reportParseFailure(context, node, parsed);
					return;
				}
				if (parsed?.type !== "expect") return;
				if (!shouldCheckAsyncAfterArguments(parsed)) return;

				const call = asyncAssertionCall(
					parsed.matcher,
					parsed.modifiers,
					asyncMatchers,
				);
				if (call) collectAsyncReport(call);
			},
			"Program:exit"() {
				const orReturned = alwaysAwait ? "" : " or returned";
				for (const { node, messageId } of descriptors)
					context.report({
						loc: node.loc,
						data: { orReturned },
						messageId,
						node,
					});
			},
		};
	},
});
