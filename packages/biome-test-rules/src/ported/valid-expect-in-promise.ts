import type { SyntaxNode, Context } from "../contracts.ts";
// Adapted from @vitest/eslint-plugin 1.6.27, commit aad57d121647efe764463c37414a8cd67ec9cf92.
// MIT; see ../../UPSTREAM-LICENSE.txt. Biome supplies syntax/scope and diagnostics.
import { AST_NODE_TYPES } from "./utils.ts";
import {
	createEslintRule,
	getAccessorValue,
	isSupportedAccessor,
	getNodeName,
	isFunction,
	isIdentifier,
} from "./utils.ts";
import { ModifierName } from "./types.ts";
import {
	findTopMostCallExpression,
	isTypeOfVitestFnCall,
	parseVitestFnCall,
} from "./parse-vitest-fn-call.ts";
const RULE_NAME = "valid-expect-in-promise";
const isPromiseChainCall = (node: SyntaxNode) => {
	if (
		node.type === AST_NODE_TYPES.CallExpression &&
		node.callee.type === AST_NODE_TYPES.MemberExpression &&
		isSupportedAccessor(node.callee.property)
	) {
		// promise methods should have at least 1 argument
		if (node.arguments.length === 0) {
			return false;
		}
		switch (getAccessorValue(node.callee.property)) {
			case "then":
				return node.arguments.length < 3;
			case "catch":
			case "finally":
				return node.arguments.length < 2;
		}
	}
	return false;
};
const isTestCaseCallWithCallbackArg = (node: SyntaxNode, context: Context) => {
	const vitestCallFn = parseVitestFnCall(node, context);
	if (vitestCallFn?.type !== "test") {
		return false;
	}
	const isVitestEach = vitestCallFn.members.some(
		(s: SyntaxNode) => getAccessorValue(s) === "each",
	);
	if (
		isVitestEach &&
		node.callee.type !== AST_NODE_TYPES.TaggedTemplateExpression
	) {
		return true;
	}
	const [, callback] = node.arguments;
	const callbackArgIndex = Number(isVitestEach);
	return (
		callback &&
		isFunction(callback) &&
		callback.params.length === 1 + callbackArgIndex
	);
};
const isPromiseMethodThatUsesValue = (
	node: SyntaxNode,
	identifier: SyntaxNode,
) => {
	const { name } = identifier;
	if (node.argument === null) {
		return false;
	}
	if (
		node.argument.type === AST_NODE_TYPES.CallExpression &&
		node.argument.arguments.length > 0
	) {
		const nodeName = getNodeName(node.argument);
		if (nodeName === null) return false;
		if (["Promise.all", "Promise.allSettled"].includes(nodeName)) {
			const [firstArg] = node.argument.arguments;
			if (
				firstArg.type === AST_NODE_TYPES.ArrayExpression &&
				firstArg.elements.some((nod) => nod && isIdentifier(nod, name))
			) {
				return true;
			}
		}
		if (
			["Promise.resolve", "Promise.reject"].includes(nodeName) &&
			node.argument.arguments.length === 1
		) {
			return isIdentifier(node.argument.arguments[0], name);
		}
	}
	return isIdentifier(node.argument, name);
};
/**
 * Attempts to determine if the runtime value represented by the given `identifier`
 * is `await`ed within the given array of elements
 */
const isValueAwaitedInElements = (
	name: string,
	elements: SyntaxNode[],
): boolean =>
	elements.some((element) => {
		switch (element?.type) {
			case AST_NODE_TYPES.AwaitExpression:
				return isIdentifier(element.argument, name);
			case AST_NODE_TYPES.ArrayExpression:
				return isValueAwaitedInElements(name, element.elements);
			default:
				return false;
		}
	});
/**
 * Attempts to determine if the runtime value represented by the given `identifier`
 * is `await`ed as an argument along the given call expression
 */
const isValueAwaitedInArguments = (name: string, call: SyntaxNode) => {
	let node = call;
	while (node) {
		if (node.type === AST_NODE_TYPES.CallExpression) {
			if (isValueAwaitedInElements(name, node.arguments)) {
				return true;
			}
			node = node.callee;
		}
		if (node.type !== AST_NODE_TYPES.MemberExpression) {
			break;
		}
		node = node.object;
	}
	return false;
};
const getLeftMostCallExpression = (call: SyntaxNode) => {
	let leftMostCallExpression = call;
	let node = call;
	while (node) {
		if (node.type === AST_NODE_TYPES.CallExpression) {
			leftMostCallExpression = node;
			node = node.callee;
		}
		if (node.type !== AST_NODE_TYPES.MemberExpression) {
			break;
		}
		node = node.object;
	}
	return leftMostCallExpression;
};
const isValueAwaitedOrReturned = (
	identifier: SyntaxNode,
	body: SyntaxNode[],
	context: Context,
): boolean => {
	for (const node of body) {
		// Earlier statements may refer to a different value of this identifier.
		if (node.range[0] <= identifier.range[0]) continue;
		const consumption = statementConsumption(node, identifier, context);
		if (consumption !== undefined) return consumption;
	}
	return false;
};

// A boolean ends the scan of this block. Undefined lets the scanner continue.
function statementConsumption(
	node: SyntaxNode,
	identifier: SyntaxNode,
	context: Context,
): boolean | undefined {
	switch (node.type) {
		case AST_NODE_TYPES.ReturnStatement:
			return isPromiseMethodThatUsesValue(node, identifier);
		case AST_NODE_TYPES.ExpressionStatement:
			return expressionConsumption(node.expression, identifier, context);
		case AST_NODE_TYPES.BlockStatement:
			if (
				isValueAwaitedOrReturned(identifier, node.body as SyntaxNode[], context)
			)
				return true;
	}
	return undefined;
}

function expressionConsumption(
	expression: SyntaxNode,
	identifier: SyntaxNode,
	context: Context,
): boolean | undefined {
	switch (expression.type) {
		case AST_NODE_TYPES.CallExpression:
			if (isCallConsumingPromise(expression, identifier.name, context))
				return true;
			break;
		case AST_NODE_TYPES.AwaitExpression:
			if (isPromiseMethodThatUsesValue(expression, identifier)) return true;
			break;
		case AST_NODE_TYPES.AssignmentExpression:
			if (!extendsTrackedPromise(expression, identifier.name)) return false;
	}
	return undefined;
}

function extendsTrackedPromise(assignment: SyntaxNode, name: string) {
	// Reassigning to a new value ends the scan unless it chains the same promise.
	return (
		isIdentifier(assignment.left, name) &&
		getNodeName(assignment.right)?.startsWith(`${name}.`) &&
		isPromiseChainCall(assignment.right)
	);
}

function isCallConsumingPromise(
	call: SyntaxNode,
	name: string,
	context: Context,
) {
	if (isValueAwaitedInArguments(name, call)) return true;
	const leftMostCall = getLeftMostCallExpression(call);
	const vitestFnCall = parseVitestFnCall(call, context);
	return (
		vitestFnCall?.type === "expect" &&
		leftMostCall.arguments.length > 0 &&
		isIdentifier(leftMostCall.arguments[0], name) &&
		vitestFnCall.members.some((member) => {
			const value = getAccessorValue(member);
			return value === ModifierName.resolves || value === ModifierName.rejects;
		})
	);
}

const findFirstBlockBodyUp = (node: SyntaxNode) => {
	let parent: SyntaxNode | undefined = node;
	while (parent) {
		if (parent.type === AST_NODE_TYPES.BlockStatement) {
			return parent.body as SyntaxNode[];
		}
		parent = parent.parent;
	}
	/* istanbul ignore next */
	throw new Error(
		`Could not find BlockStatement - please file a github issue at https://github.com/vitest-dev/eslint-plugin-vitest`,
	);
};
const isDirectlyWithinTestCaseCall = (node: SyntaxNode, context: Context) => {
	let parent: SyntaxNode | undefined = node;
	while (parent) {
		if (isFunction(parent)) {
			parent = parent.parent;
			return (
				parent?.type === AST_NODE_TYPES.CallExpression &&
				isTypeOfVitestFnCall(parent, context, ["test"])
			);
		}
		parent = parent.parent;
	}
	return false;
};
const isVariableAwaitedOrReturned = (
	variable: SyntaxNode,
	context: Context,
) => {
	const body = findFirstBlockBodyUp(variable);
	// it's pretty much impossible for us to track destructuring assignments,
	// so we return true to bailout gracefully
	if (!isIdentifier(variable.id)) {
		return true;
	}
	return isValueAwaitedOrReturned(variable.id, body, context);
};
export default createEslintRule({
	name: RULE_NAME,
	meta: {
		docs: {
			description:
				"require promises that have expectations in their chain to be valid",
		},
		messages: {
			expectInFloatingPromise:
				"This promise should either be returned or awaited to ensure the expects in its chain are called",
		},
		type: "suggestion",
		schema: [],
	},
	create(context) {
		let inTestCaseWithDoneCallback = false;
		// an array of booleans representing each promise chain we enter, with the
		// boolean value representing if we think a given chain contains an expect
		// in it's body.
		//
		// since we only care about the inner-most chain, we represent the state in
		// reverse with the inner-most being the first item, as that makes it
		// slightly less code to assign to by not needing to know the length
		const chains: boolean[] = [];
		return {
			CallExpression(node) {
				// there are too many ways that the done argument could be used with
				// promises that contain expect that would make the promise safe for us
				if (isTestCaseCallWithCallbackArg(node, context)) {
					inTestCaseWithDoneCallback = true;
					return;
				}
				// if this call expression is a promise chain, add it to the stack with
				// value of "false", as we assume there are no expect calls initially
				if (isPromiseChainCall(node)) {
					chains.unshift(false);
					return;
				}
				// if we're within a promise chain, and this call expression looks like
				// an expect call, mark the deepest chain as having an expect call
				if (
					chains.length > 0 &&
					isTypeOfVitestFnCall(node, context, ["expect"])
				) {
					chains[0] = true;
				}
			},
			"CallExpression:exit"(node) {
				// there are too many ways that the "done" argument could be used to
				// make promises containing expects safe in a test for us to be able to
				// accurately check, so we just bail out completely if it's present
				if (inTestCaseWithDoneCallback) {
					if (isTypeOfVitestFnCall(node, context, ["test"])) {
						inTestCaseWithDoneCallback = false;
					}
					return;
				}
				if (!isPromiseChainCall(node)) {
					return;
				}
				// since we're exiting this call expression (which is a promise chain)
				// we remove it from the stack of chains, since we're unwinding
				const hasExpectCall = chains.shift();
				// if the promise chain we're exiting doesn't contain an expect,
				// then we don't need to check it for anything
				if (!hasExpectCall) {
					return;
				}
				const { parent } = findTopMostCallExpression(node);
				// if we don't have a parent (which is technically impossible at runtime)
				// or our parent is not directly within the test case, we stop checking
				// because we're most likely in the body of a function being defined
				// within the test, which we can't track
				if (!parent || !isDirectlyWithinTestCaseCall(parent, context)) {
					return;
				}
				switch (parent.type) {
					case AST_NODE_TYPES.VariableDeclarator: {
						if (isVariableAwaitedOrReturned(parent, context)) {
							return;
						}
						break;
					}
					case AST_NODE_TYPES.AssignmentExpression: {
						if (
							parent.left.type === AST_NODE_TYPES.Identifier &&
							isValueAwaitedOrReturned(
								parent.left,
								findFirstBlockBodyUp(parent),
								context,
							)
						) {
							return;
						}
						break;
					}
					case AST_NODE_TYPES.ExpressionStatement:
						break;
					default:
						return;
				}
				context.report({
					messageId: "expectInFloatingPromise",
					node: parent,
				});
			},
		};
	},
});
