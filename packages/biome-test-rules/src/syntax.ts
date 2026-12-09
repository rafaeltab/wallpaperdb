import type { NativeNode } from "./native-view.ts";
import type { SyntaxNode, Visitor } from "./contracts.ts";
// ESTree-shaped syntax views for the pinned rule algorithms. This is not a parser:
// Biome supplies every source node. Views have stable identity within one traversal.
export function stringValue(text: string) {
	return decodeEscapes(text.slice(1, -1));
}

// ESTree Identifier.name is decoded; native token text retains source escapes.
export function identifierValue(text: string) {
	return decodeEscapes(text);
}

function decodeCodePoint(value: string) {
	const digits = value.startsWith("u{") ? value.slice(2, -1) : value.slice(1);
	const code = Number.parseInt(digits, 16);
	return code <= 0x10ffff ? String.fromCodePoint(code) : undefined;
}

const escapeReplacements: Record<string, string> = {
	n: "\n",
	r: "\r",
	t: "\t",
	b: "\b",
	f: "\f",
	v: "\v",
	0: "\0",
};

export function decodeEscapes(text: string) {
	return text.replace(
		/\\(?:u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|\r\n|[\s\S])/g,
		(sequence) => {
			const value = sequence.slice(1);
			if (/^[ux]/.test(value)) {
				return decodeCodePoint(value) ?? sequence;
			}
			if (["\n", "\r", "\r\n"].includes(value)) return "";
			return escapeReplacements[value] ?? value;
		},
	);
}

export function syntaxTree(root: NativeNode): SyntaxNode {
	const source = root.text;
	const lineStarts = [0];
	for (
		let newline = source.indexOf("\n");
		newline !== -1;
		newline = source.indexOf("\n", newline + 1)
	) {
		lineStarts.push(newline + 1);
	}
	const location = (offset: number) => {
		const position = Math.min(offset, source.length);
		let low = 0;
		let high = lineStarts.length;
		while (low + 1 < high) {
			const middle = Math.floor((low + high) / 2);
			if (lineStarts[middle] <= position) low = middle;
			else high = middle;
		}
		return { line: low + 1, column: position - lineStarts[low] };
	};
	function build(
		native: NativeNode | undefined,
		start = 0,
		sourceText?: string,
	): SyntaxNode | null {
		if (!native) return null;
		const text = sourceText ?? native.text;
		// biome-ignore lint/plugin/noTypeAssertion: SyntaxNode is populated incrementally by kind-specific ESTree projections
		const node = {
			native,
			type: native.kind,
			range: [start, start + text.length],
			children: [],
		} as unknown as SyntaxNode;
		node.loc = { start: location(start), end: location(node.range[1]) };
		let cursor = 0;
		function child(value: NativeNode | undefined): SyntaxNode {
			// biome-ignore lint/plugin/noTypeAssertion: ESTree adapters represent absent child slots with null on SyntaxNode fields
			if (!value) return null as unknown as SyntaxNode;
			const childText = value.text;
			let index = text.indexOf(childText, cursor);
			if (index < 0) index = text.indexOf(childText);
			const result = build(value, start + Math.max(index, 0), childText);
			cursor = Math.max(cursor, index + childText.length);
			if (result) {
				result.parent = node;
				node.children.push(result);
			}
			// biome-ignore lint/plugin/noTypeAssertion: project() returns null only for skipped syntax kinds; callers read child slots as SyntaxNode
			return result as SyntaxNode;
		}
		const list = (values: readonly NativeNode[] | undefined) =>
			(values ?? []).map(child).filter(Boolean);
		function withDefault(
			left: SyntaxNode,
			initializer: { expression?: NativeNode } | undefined,
		): SyntaxNode {
			if (!initializer) return left;
			const right = child(initializer.expression);
			// biome-ignore lint/plugin/noTypeAssertion: AssignmentPattern populates only pattern-relevant fields of the unified SyntaxNode shape
			const pattern = {
				native,
				type: "AssignmentPattern",
				range: [left.range[0], right.range[1]],
				loc: { start: left.loc.start, end: right.loc.end },
				parent: node,
				left,
				right,
				children: [left, right],
			} as unknown as SyntaxNode;
			reparentChildren(pattern.children, pattern);
			node.children = node.children.filter((n) => n !== left && n !== right);
			node.children.push(pattern);
			return pattern;
		}
		return project(native.kind, native, {
			node,
			text,
			child,
			list,
			withDefault,
		});
	}
	const tree = build(root, 0, source);
	if (!tree) throw new Error("Expected a syntax tree root");
	tree.parent = undefined;
	return tree;
}

type NativeByKind = { [Node in NativeNode as Node["kind"]]: Node };

interface Projection {
	node: SyntaxNode;
	text: string;
	child(value: NativeNode | undefined): SyntaxNode;
	list(values: readonly NativeNode[] | undefined): SyntaxNode[];
	withDefault(
		left: SyntaxNode,
		initializer: { expression?: NativeNode } | undefined,
	): SyntaxNode;
}

type Projections = {
	[Kind in keyof NativeByKind]?: (
		native: NativeByKind[Kind],
		projection: Projection,
	) => SyntaxNode | null;
};

function project<Kind extends keyof NativeByKind>(
	kind: Kind,
	native: NativeByKind[Kind],
	projection: Projection,
) {
	const convert = projections[kind];
	if (convert) return convert(native, projection);
	projection.list(native.children());
	return projection.node;
}

function reparentChildren(children: SyntaxNode[], parent: SyntaxNode) {
	for (const child of children) child.parent = parent;
}

function projectProgram(
	native: NativeByKind["JS_MODULE" | "JS_SCRIPT"],
	{ node, list }: Projection,
) {
	node.type = "Program";
	node.body = list(native.items ?? native.statements);
	return node;
}

function projectParentheses(
	native: NativeByKind[
		| "JS_PARENTHESIZED_EXPRESSION"
		| "JS_PARENTHESIZED_ASSIGNMENT"],
	{ child }: Projection,
) {
	return child(native.expression ?? native.assignment);
}

function projectIdentifier(_native: NativeNode, { node, text }: Projection) {
	node.type = "Identifier";
	node.name = identifierValue(text);
	return node;
}

function projectPrimitive(
	_native: NativeByKind[
		| "JS_NUMBER_LITERAL_EXPRESSION"
		| "JS_BOOLEAN_LITERAL_EXPRESSION"
		| "JS_NULL_LITERAL_EXPRESSION"],
	{ node, text }: Projection,
) {
	node.type = "Literal";
	node.value =
		text === "true"
			? true
			: text === "false"
				? false
				: text === "null"
					? null
					: Number(text);
	return node;
}

function projectCall(
	native: NativeByKind["JS_CALL_EXPRESSION" | "JS_NEW_EXPRESSION"],
	{ node, child, list }: Projection,
) {
	node.type =
		native.kind === "JS_CALL_EXPRESSION" ? "CallExpression" : "NewExpression";
	node.callee = child(native.callee);
	node.arguments = list(native.arguments?.args);
	return node;
}

function projectMember(
	native: NativeByKind[
		| "JS_STATIC_MEMBER_EXPRESSION"
		| "JS_COMPUTED_MEMBER_EXPRESSION"],
	{ node, child }: Projection,
) {
	node.type = "MemberExpression";
	node.computed = native.kind === "JS_COMPUTED_MEMBER_EXPRESSION";
	node.object = child(native.object);
	node.property = child(native.member);
	return node;
}

function projectUnary(
	native: NativeByKind[
		| "JS_AWAIT_EXPRESSION"
		| "JS_UNARY_EXPRESSION"
		| "JS_SPREAD"],
	{ node, child }: Projection,
) {
	node.type =
		native.kind === "JS_AWAIT_EXPRESSION"
			? "AwaitExpression"
			: native.kind === "JS_SPREAD"
				? "SpreadElement"
				: "UnaryExpression";
	node.operator = native.operatorToken;
	node.argument = child(native.argument);
	return node;
}

const functionTypes = {
	JS_ARROW_FUNCTION_EXPRESSION: "ArrowFunctionExpression",
	JS_FUNCTION_EXPRESSION: "FunctionExpression",
	JS_FUNCTION_DECLARATION: "FunctionDeclaration",
} as const;

function projectFunction(
	native: NativeByKind[
		| "JS_ARROW_FUNCTION_EXPRESSION"
		| "JS_FUNCTION_EXPRESSION"
		| "JS_FUNCTION_DECLARATION"],
	{ node, child, list }: Projection,
) {
	node.type = functionTypes[native.kind];
	node.id = child(native.id);
	node.params = list(
		native.parameters?.kind === "JS_PARAMETERS"
			? native.parameters.items
			: native.parameters
				? [native.parameters]
				: [],
	);
	node.body = child(native.body);
	return node;
}

function projectBlock(
	native: NativeByKind["JS_FUNCTION_BODY" | "JS_BLOCK_STATEMENT"],
	{ node, list }: Projection,
) {
	node.type = "BlockStatement";
	node.body = list(native.statements);
	return node;
}

function projectObject(
	native: NativeByKind["JS_OBJECT_EXPRESSION" | "JS_OBJECT_BINDING_PATTERN"],
	{ node, list }: Projection,
) {
	node.type =
		native.kind === "JS_OBJECT_EXPRESSION"
			? "ObjectExpression"
			: "ObjectPattern";
	node.properties = list(native.members ?? native.properties);
	return node;
}

function projectProperty(
	native: NativeByKind[
		| "JS_PROPERTY_OBJECT_MEMBER"
		| "JS_OBJECT_BINDING_PATTERN_PROPERTY"],
	{ node, child, withDefault }: Projection,
) {
	node.type = "Property";
	const key = native.name ?? native.member;
	node.computed = key?.kind === "JS_COMPUTED_MEMBER_NAME";
	node.key = child(key);
	node.value = withDefault(child(native.value ?? native.pattern), native.init);
	return node;
}

function methodParameters(
	parameters:
		| NativeByKind["JS_PARAMETERS" | "JS_CONSTRUCTOR_PARAMETERS"]
		| undefined,
	setterParameter: NativeNode | undefined,
) {
	if (parameters) return parameters.items ?? parameters.parameters;
	return setterParameter ? [setterParameter] : [];
}

function projectMethod(
	native: NativeByKind[
		| "JS_METHOD_OBJECT_MEMBER"
		| "JS_GETTER_OBJECT_MEMBER"
		| "JS_SETTER_OBJECT_MEMBER"
		| "JS_CONSTRUCTOR_CLASS_MEMBER"
		| "JS_GETTER_CLASS_MEMBER"
		| "JS_SETTER_CLASS_MEMBER"
		| "JS_METHOD_CLASS_MEMBER"],
	{ node, child, list }: Projection,
) {
	node.type = native.kind.endsWith("_CLASS_MEMBER")
		? "MethodDefinition"
		: "Property";
	node.decorators = list(native.modifiers);
	node.computed = native.name?.kind === "JS_COMPUTED_MEMBER_NAME";
	node.key = child(native.name);
	// biome-ignore lint/plugin/noTypeAssertion: synthetic ESTree FunctionExpression populates only function fields of SyntaxNode
	const fn = {
		native,
		type: "FunctionExpression",
		range: node.range,
		loc: node.loc,
		parent: node,
		children: [],
	} as unknown as SyntaxNode;
	fn.params = list(methodParameters(native.parameters, native.parameter));
	fn.body = child(native.body);
	fn.children = [...fn.params, fn.body].filter(Boolean);
	reparentChildren(fn.children, fn);
	node.value = fn;
	node.children = [...node.decorators, node.key, fn].filter(Boolean);
	return node;
}

function projectShorthand(
	native: NativeByKind[
		| "JS_SHORTHAND_PROPERTY_OBJECT_MEMBER"
		| "JS_OBJECT_BINDING_PATTERN_SHORTHAND_PROPERTY"],
	{ node, child, withDefault }: Projection,
) {
	node.type = "Property";
	const identifier = native.name ?? native.identifier;
	node.key = child(identifier);
	node.value = withDefault(child(identifier), native.init);
	return node;
}

const binaryTypes = {
	JS_ASSIGNMENT_EXPRESSION: "AssignmentExpression",
	JS_LOGICAL_EXPRESSION: "LogicalExpression",
	JS_BINARY_EXPRESSION: "BinaryExpression",
} as const;

function projectBinary(
	native: NativeByKind[
		| "JS_ASSIGNMENT_EXPRESSION"
		| "JS_LOGICAL_EXPRESSION"
		| "JS_BINARY_EXPRESSION"],
	{ node, child }: Projection,
) {
	node.type = binaryTypes[native.kind];
	node.operator = native.operatorToken;
	node.left = child(native.left);
	node.right = child(native.right);
	return node;
}

const typeAssertionTypes = {
	TS_AS_EXPRESSION: "TSAsExpression",
	TS_TYPE_ASSERTION_EXPRESSION: "TSTypeAssertion",
	TS_NON_NULL_ASSERTION_EXPRESSION: "TSNonNullExpression",
	TS_SATISFIES_EXPRESSION: "TSNonNullExpression",
} as const;

function projectTypeAssertion(
	native: NativeByKind[
		| "TS_AS_EXPRESSION"
		| "TS_TYPE_ASSERTION_EXPRESSION"
		| "TS_NON_NULL_ASSERTION_EXPRESSION"
		| "TS_SATISFIES_EXPRESSION"],
	{ node, child }: Projection,
) {
	node.type = typeAssertionTypes[native.kind];
	node.expression = child(native.expression);
	return node;
}

const projections: Projections = {
	JS_MODULE: projectProgram,
	JS_SCRIPT: projectProgram,
	JS_PARENTHESIZED_EXPRESSION: projectParentheses,
	JS_PARENTHESIZED_ASSIGNMENT: projectParentheses,
	JS_IDENTIFIER_EXPRESSION(native, { node, text }) {
		node.type = "Identifier";
		node.name = identifierValue(native.name?.text ?? text);
		node.native = native.name ?? native;
		return node;
	},
	JS_IDENTIFIER_BINDING: projectIdentifier,
	JS_REFERENCE_IDENTIFIER: projectIdentifier,
	JS_IDENTIFIER_ASSIGNMENT: projectIdentifier,
	JS_LITERAL_MEMBER_NAME(_native, { node, text }) {
		node.type = /^["']/.test(text) ? "Literal" : "Identifier";
		if (node.type === "Literal") node.value = stringValue(text);
		else node.name = identifierValue(text);
		return node;
	},
	JS_STRING_LITERAL_EXPRESSION(_native, { node, text }) {
		node.type = "Literal";
		node.value = stringValue(text);
		return node;
	},
	JS_NUMBER_LITERAL_EXPRESSION: projectPrimitive,
	JS_BOOLEAN_LITERAL_EXPRESSION: projectPrimitive,
	JS_NULL_LITERAL_EXPRESSION: projectPrimitive,
	JS_CALL_EXPRESSION: projectCall,
	JS_NEW_EXPRESSION: projectCall,
	JS_STATIC_MEMBER_EXPRESSION: projectMember,
	JS_COMPUTED_MEMBER_EXPRESSION: projectMember,
	JS_NAME: projectIdentifier,
	JS_AWAIT_EXPRESSION: projectUnary,
	JS_UNARY_EXPRESSION: projectUnary,
	JS_SPREAD: projectUnary,
	JS_RETURN_STATEMENT(native, { node, child }) {
		node.type = "ReturnStatement";
		node.argument = child(native.argument);
		return node;
	},
	JS_EXPRESSION_STATEMENT(native, { node, child }) {
		node.type = "ExpressionStatement";
		node.expression = child(native.expression);
		return node;
	},
	JS_VARIABLE_STATEMENT(native, { child }) {
		return child(native.declaration);
	},
	JS_VARIABLE_DECLARATION(native, { node, list }) {
		node.type = "VariableDeclaration";
		node.declarations = list(native.declarators);
		return node;
	},
	JS_VARIABLE_DECLARATOR(native, { node, child }) {
		node.type = "VariableDeclarator";
		node.id = child(native.id);
		node.init = child(native.initializer?.expression);
		return node;
	},
	JS_ARROW_FUNCTION_EXPRESSION: projectFunction,
	JS_FUNCTION_EXPRESSION: projectFunction,
	JS_FUNCTION_DECLARATION: projectFunction,
	JS_FORMAL_PARAMETER(native, { child, withDefault }) {
		return withDefault(child(native.binding), native.initializer);
	},
	JS_FUNCTION_BODY: projectBlock,
	JS_BLOCK_STATEMENT: projectBlock,
	JS_ARRAY_EXPRESSION(native, { node, list }) {
		node.type = "ArrayExpression";
		node.elements = list(native.elements);
		return node;
	},
	JS_OBJECT_EXPRESSION: projectObject,
	JS_OBJECT_BINDING_PATTERN: projectObject,
	JS_PROPERTY_OBJECT_MEMBER: projectProperty,
	JS_OBJECT_BINDING_PATTERN_PROPERTY: projectProperty,
	JS_METHOD_OBJECT_MEMBER: projectMethod,
	JS_GETTER_OBJECT_MEMBER: projectMethod,
	JS_SETTER_OBJECT_MEMBER: projectMethod,
	JS_CONSTRUCTOR_CLASS_MEMBER: projectMethod,
	JS_GETTER_CLASS_MEMBER: projectMethod,
	JS_SETTER_CLASS_MEMBER: projectMethod,
	JS_METHOD_CLASS_MEMBER: projectMethod,
	JS_SHORTHAND_PROPERTY_OBJECT_MEMBER: projectShorthand,
	JS_OBJECT_BINDING_PATTERN_SHORTHAND_PROPERTY: projectShorthand,
	JS_COMPUTED_MEMBER_NAME(native, { child }) {
		return child(native.expression);
	},
	JS_CONDITIONAL_EXPRESSION(native, { node, child }) {
		node.type = "ConditionalExpression";
		// biome-ignore lint/plugin/noTypeAssertion: View<AnyJsExpression | undefined> from NativeByKind widens to NativeNode | undefined for child()
		node.test = child(native.test as NativeNode | undefined);
		// biome-ignore lint/plugin/noTypeAssertion: View<AnyJsExpression | undefined> from NativeByKind widens to NativeNode | undefined for child()
		node.consequent = child(native.consequent as NativeNode | undefined);
		node.alternate = child(native.alternate);
		return node;
	},
	JS_ASSIGNMENT_EXPRESSION: projectBinary,
	JS_LOGICAL_EXPRESSION: projectBinary,
	JS_BINARY_EXPRESSION: projectBinary,
	JS_SEQUENCE_EXPRESSION(native, { node, child }) {
		node.type = "SequenceExpression";
		const left = child(native.left);
		const right = child(native.right);
		node.expressions =
			left?.type === "SequenceExpression"
				? [...left.expressions, right]
				: [left, right];
		node.children = node.expressions;
		reparentChildren(node.children, node);
		return node;
	},
	JS_TEMPLATE_EXPRESSION(native, { node, child }) {
		if (native.tag) {
			node.type = "TaggedTemplateExpression";
			node.tag = child(native.tag);
		} else node.type = "TemplateLiteral";
		// ESTree keeps one quasi on each side of every interpolation,
		// including empty boundaries omitted from Biome's chunk elements.
		node.quasis = [{ value: { raw: "" } }];
		node.expressions = [];
		for (const element of native.elements) {
			if (element.kind === "JS_TEMPLATE_CHUNK_ELEMENT")
				node.quasis[node.quasis.length - 1].value.raw += element.text;
			else {
				node.expressions.push(child(element.expression ?? element));
				node.quasis.push({ value: { raw: "" } });
			}
		}
		return node;
	},
	TS_AS_EXPRESSION: projectTypeAssertion,
	TS_TYPE_ASSERTION_EXPRESSION: projectTypeAssertion,
	TS_NON_NULL_ASSERTION_EXPRESSION: projectTypeAssertion,
	TS_SATISFIES_EXPRESSION: projectTypeAssertion,
};

function dispatchVisit(visitor: Visitor, event: string, node: SyntaxNode) {
	const handler = visitor[event];
	if (handler) Reflect.apply(handler, visitor, [node]);
}

export function visitSyntax(node: SyntaxNode, visitor: Visitor): void {
	dispatchVisit(visitor, node.type, node);
	for (const child of node.children) visitSyntax(child, visitor);
	dispatchVisit(visitor, `${node.type}:exit`, node);
}
