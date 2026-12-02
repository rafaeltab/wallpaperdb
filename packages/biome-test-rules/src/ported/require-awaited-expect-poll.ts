import type { SyntaxNode } from "../contracts.ts";
// Adapted from @vitest/eslint-plugin 1.6.27, commit aad57d121647efe764463c37414a8cd67ec9cf92.
// MIT; see ../../UPSTREAM-LICENSE.txt. Biome supplies syntax/scope and diagnostics.
import { AST_NODE_TYPES } from "./utils.ts";
import { createEslintRule, getAccessorValue } from "./utils.ts";
import { parseVitestFnCall } from "./parse-vitest-fn-call.ts";
const RULE_NAME = "require-awaited-expect-poll";
export default createEslintRule({
	name: RULE_NAME,
	meta: {
		docs: {
			requiresTypeChecking: false,
			recommended: false,
			description: "ensure that every `expect.poll` call is awaited",
		},
		messages: {
			notAwaited: "`{{ method }}` calls should be awaited",
		},
		type: "problem",
		schema: [],
	},
	create(context) {
		const reported = new Set();
		return {
			CallExpression(node) {
				const assertion = pollAssertion(parseVitestFnCall(node, context));
				if (!assertion) return;
				const { member, head } = assertion;
				const nodeToReport = reportTarget(member);
				if (reported.has(nodeToReport)) {
					return;
				}
				const topMostNode = skipSequenceExpressions(
					skipMatchersAndModifiers(head),
				);
				if (isHandled(topMostNode)) return;
				context.report({
					node: nodeToReport,
					messageId: "notAwaited",
					data: {
						method: `expect.${getAccessorValue(member)}`,
					},
				});
				reported.add(nodeToReport);
			},
		};
	},
});
function pollAssertion(call: ReturnType<typeof parseVitestFnCall>) {
	if (call?.type !== "expect") return undefined;
	const [member] = call.members;
	return member && memberRequiresAwait(member)
		? { member, head: call.head.node }
		: undefined;
}

function reportTarget(member: SyntaxNode) {
	if (!member.parent) throw new Error("Expected an assertion member parent");
	return member.parent;
}

function isHandled(node: SyntaxNode) {
	const parentType = node.parent?.type;
	return (
		parentType === AST_NODE_TYPES.AwaitExpression ||
		parentType === AST_NODE_TYPES.ReturnStatement
	);
}

const awaitedMembers = ["poll", "element"];
function memberRequiresAwait(member: SyntaxNode) {
	return awaitedMembers.includes(getAccessorValue(member));
}
function skipMatchersAndModifiers(node: SyntaxNode) {
	let currentNode = node;
	while (
		currentNode.parent?.type === AST_NODE_TYPES.MemberExpression ||
		currentNode.parent?.type === AST_NODE_TYPES.CallExpression
	) {
		currentNode = currentNode.parent;
	}
	return currentNode;
}
function skipSequenceExpressions(node: SyntaxNode) {
	let currentNode = node;
	while (
		currentNode.parent?.type === AST_NODE_TYPES.SequenceExpression &&
		currentNode.parent.expressions.at(-1) === currentNode
	) {
		currentNode = currentNode.parent;
	}
	return currentNode;
}
