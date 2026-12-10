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
const promiseChainArity = new Map([
	["then", 2],
	["catch", 1],
	["finally", 1],
]);

function promiseChainMethod(node: SyntaxNode) {
	if (node.type !== AST_NODE_TYPES.CallExpression) return undefined;
	const { callee } = node;
	if (callee.type !== AST_NODE_TYPES.MemberExpression) return undefined;
	return isSupportedAccessor(callee.property)
		? getAccessorValue(callee.property)
		: undefined;
}

const isPromiseChainCall = (node: SyntaxNode) => {
	const method = promiseChainMethod(node);
	if (method === undefined) return false;
	const maxArgs = promiseChainArity.get(method) ?? 0;
	return node.arguments.length > 0 && node.arguments.length <= maxArgs;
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
	return hasDoneCallback(node.arguments[1], 1 + Number(isVitestEach));
};

function hasDoneCallback(callback: SyntaxNode | undefined, parameters: number) {
	return (
		callback && isFunction(callback) && callback.params.length === parameters
	);
}

function aggregateUsesValue(argument: SyntaxNode, name: string) {
	return (
		argument.type === AST_NODE_TYPES.ArrayExpression &&
		argument.elements.some((element) => element && isIdentifier(element, name))
	);
}

function promiseCallUsesValue(call: SyntaxNode, name: string) {
	const [first] = call.arguments;
	if (!first) return false;
	const method = getNodeName(call);
	if (method === null) return false;
	if (["Promise.all", "Promise.allSettled"].includes(method))
		return aggregateUsesValue(first, name);
	return isSingleValuePromiseMethod(method, call.arguments, name);
}

function isSingleValuePromiseMethod(
	method: string,
	args: SyntaxNode[],
	name: string,
) {
	return (
		["Promise.resolve", "Promise.reject"].includes(method) &&
		args.length === 1 &&
		isIdentifier(args[0], name)
	);
}

const isPromiseMethodThatUsesValue = (
	node: SyntaxNode,
	identifier: SyntaxNode,
) => {
	const argument = node.argument;
	if (argument === null) return false;
	return argument.type === AST_NODE_TYPES.CallExpression
		? promiseCallUsesValue(argument, identifier.name)
		: isIdentifier(argument, identifier.name);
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
				Array.isArray(node.body) &&
				isValueAwaitedOrReturned(identifier, node.body, context)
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
	if (expression.type === AST_NODE_TYPES.AssignmentExpression)
		return extendsTrackedPromise(expression, identifier.name)
			? undefined
			: false;
	if (isConsumingExpression(expression, identifier, context)) return true;
	return undefined;
}

function isConsumingExpression(
	expression: SyntaxNode,
	identifier: SyntaxNode,
	context: Context,
) {
	if (expression.type === AST_NODE_TYPES.CallExpression)
		return isCallConsumingPromise(expression, identifier.name, context);
	return (
		expression.type === AST_NODE_TYPES.AwaitExpression &&
		isPromiseMethodThatUsesValue(expression, identifier)
	);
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
	return (
		isValueAwaitedInArguments(name, call) ||
		isPromiseAssertion(call, name, context)
	);
}

function isPromiseAssertion(call: SyntaxNode, name: string, context: Context) {
	const assertion = parseVitestFnCall(call, context);
	if (assertion?.type !== "expect") return false;
	const [argument] = getLeftMostCallExpression(call).arguments;
	return (
		!!argument &&
		isIdentifier(argument, name) &&
		assertion.members.some((member) => {
			const value = getAccessorValue(member);
			return value === ModifierName.resolves || value === ModifierName.rejects;
		})
	);
}

const findFirstBlockBodyUp = (node: SyntaxNode) => {
	let parent: SyntaxNode | undefined = node;
	while (parent) {
		if (
			parent.type === AST_NODE_TYPES.BlockStatement &&
			Array.isArray(parent.body)
		) {
			return parent.body;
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
function isUnconsumedAssignment(assignment: SyntaxNode, context: Context) {
	return (
		assignment.left.type !== AST_NODE_TYPES.Identifier ||
		!isValueAwaitedOrReturned(
			assignment.left,
			findFirstBlockBodyUp(assignment),
			context,
		)
	);
}

function isFloatingParent(parent: SyntaxNode, context: Context) {
	switch (parent.type) {
		case AST_NODE_TYPES.VariableDeclarator:
			return !isVariableAwaitedOrReturned(parent, context);
		case AST_NODE_TYPES.AssignmentExpression:
			return isUnconsumedAssignment(parent, context);
		case AST_NODE_TYPES.ExpressionStatement:
			return true;
		default:
			return false;
	}
}

function shouldReportPromise(
	parent: SyntaxNode | undefined,
	context: Context,
): parent is SyntaxNode {
	return (
		parent !== undefined &&
		isDirectlyWithinTestCaseCall(parent, context) &&
		isFloatingParent(parent, context)
	);
}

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
				// Done callbacks can consume promises in ways we cannot track.
				if (inTestCaseWithDoneCallback) {
					inTestCaseWithDoneCallback = !isTypeOfVitestFnCall(node, context, [
						"test",
					]);
					return;
				}
				if (!isPromiseChainCall(node) || !chains.shift()) return;
				const { parent } = findTopMostCallExpression(node);
				if (!shouldReportPromise(parent, context)) return;
				context.report({ messageId: "expectInFloatingPromise", node: parent });
			},
		};
	},
});
