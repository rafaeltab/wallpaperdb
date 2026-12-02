import type { SyntaxNode, AdaptedRule, Context } from "../src/contracts.ts";
import type { NativeNode } from "../src/native-view.ts";
interface Input {
	kind: string;
	text: string;
	[key: string]: unknown;
}
import { expect, test } from "vitest";
import { syntaxTree, visitSyntax } from "../src/syntax.ts";
import { parseVitestFnCallWithReason } from "../src/ported/parse-vitest-fn-call.ts";
import validExpect from "../src/ported/valid-expect.ts";
import validExpectInPromise from "../src/ported/valid-expect-in-promise.ts";
import requireAwaitedExpectPoll from "../src/ported/require-awaited-expect-poll.ts";
import noRetries from "../src/retry.ts";

// Finite input records for the syntax adapter's existing boundary. These do not
// parse source or implement Biome's semantic model. CLI tests own that integration.
const identifier = (name: string) => ({
	kind: "JS_IDENTIFIER_EXPRESSION",
	text: name,
	name: { kind: "JS_REFERENCE_IDENTIFIER", text: name },
});
const literal = (value: string | number) => ({
	kind:
		typeof value === "string"
			? "JS_STRING_LITERAL_EXPRESSION"
			: "JS_NUMBER_LITERAL_EXPRESSION",
	text: JSON.stringify(value),
});
const member = (object: Input, name: string) => ({
	kind: "JS_STATIC_MEMBER_EXPRESSION",
	text: `${object.text}.${name}`,
	object,
	member: { kind: "JS_NAME", text: name },
});
const call = (callee: Input, args: Input[] = []) => ({
	kind: "JS_CALL_EXPRESSION",
	text: `${callee.text}(${args.map((arg) => arg.text).join(",")})`,
	callee,
	arguments: { args },
});
const statement = (expression: Input) => ({
	kind: "JS_EXPRESSION_STATEMENT",
	text: `${expression.text};`,
	expression,
});
const awaited = (argument: Input) => ({
	kind: "JS_AWAIT_EXPRESSION",
	text: `await ${argument.text}`,
	argument,
});
const returned = (argument: Input) => ({
	kind: "JS_RETURN_STATEMENT",
	text: `return ${argument.text};`,
	argument,
});
const block = (statements: Input[]) => ({
	kind: "JS_FUNCTION_BODY",
	text: `{${statements.map((node) => node.text).join("\n")}}`,
	statements,
});
const arrow = (body: Input) => ({
	kind: "JS_ARROW_FUNCTION_EXPRESSION",
	text: `()=>${body.text}`,
	body,
});
const property = (name: string, value: Input) => ({
	kind: "JS_PROPERTY_OBJECT_MEMBER",
	text: `${name}:${value.text}`,
	name: { kind: "JS_LITERAL_MEMBER_NAME", text: name },
	value,
});
const object = (members: Input[]) => ({
	kind: "JS_OBJECT_EXPRESSION",
	text: `{${members.map((node) => node.text).join(",")}}`,
	members,
});
const assertion = (modifiers: string[] = [], args = [literal(1)]) => {
	let expression: Input = call(identifier("expect"), args);
	for (const modifier of modifiers) expression = member(expression, modifier);
	return call(member(expression, "toBe"), [literal(1)]);
};
const initializedVariable = (
	name: string,
	initializer: Input,
	keyword: "const" | "let" = "const",
): Input => ({
	kind: "JS_VARIABLE_DECLARATION",
	text: `${keyword} ${name}=${initializer.text};`,
	declarators: [
		{
			kind: "JS_VARIABLE_DECLARATOR",
			text: `${name}=${initializer.text}`,
			id: { kind: "JS_IDENTIFIER_BINDING", text: name },
			initializer: { expression: initializer },
		},
	],
});
const registration = (body: Input[]) =>
	call(identifier("test"), [literal("case"), arrow(block(body))]);

test("retry keys decode escaped spellings without rejecting unrelated keys", () => {
	for (const [key, expected] of [
		[String.raw`"re\u0074ry"`, ["retry"]],
		[String.raw`"re\u{74}\x72y"`, ["retry"]],
		['"re\\\ntry"', ["retry"]],
		[String.raw`"re\ttry"`, []],
	] as const) {
		expect(
			diagnose(noRetries, [
				statement(
					call(identifier("test"), [
						literal("case"),
						object([property(key, literal(3))]),
						arrow(block([])),
					]),
				),
			]),
			key,
		).toStrictEqual(expected);
	}
});

function diagnose(rule: AdaptedRule, statements: Input[]) {
	const tree = syntaxTree({
		kind: "JS_MODULE",
		text: statements.map((node) => node.text).join("\n"),
		items: statements,
	} as unknown as NativeNode);
	const nodes: SyntaxNode[] = [];
	visitSyntax(
		tree,
		new Proxy(
			{},
			{
				get: (_, key) =>
					String(key).endsWith(":exit")
						? undefined
						: (node: SyntaxNode) => nodes.push(node),
			},
		),
	);
	const reports: string[] = [];
	const context: Context = {
		// These contracts use unbound Vitest globals. Binding/import and native
		// scope correctness remain covered by actual CLI fixtures.
		model: { scope: () => undefined, binding: () => undefined },
		nodes,
		settings: { vitest: {} },
		report: (report) => reports.push(report.messageId),
	};
	const options =
		rule === validExpect
			? [{ ...required(rule.meta.defaultOptions)[0], maxArgs: 2 }]
			: (rule.meta.defaultOptions ?? []);
	visitSyntax(tree, rule.create(context, options));
	return reports;
}

test("syntax locations retain UTF-16 columns and LF-only line boundaries", () => {
	const tree = syntaxTree({
		kind: "JS_MODULE",
		text: "\ufeff/*😀*/one;\r\n\n  two;\r\u2028one;",
		items: ["one", "two", "one"].map((name) => statement(identifier(name))),
	} as unknown as NativeNode);
	expect(tree.loc).toStrictEqual({
		start: { line: 1, column: 0 },
		end: { line: 3, column: 12 },
	});
	expect((tree.body as SyntaxNode[]).map((node) => node.loc)).toStrictEqual([
		{ start: { line: 1, column: 7 }, end: { line: 1, column: 11 } },
		{ start: { line: 3, column: 2 }, end: { line: 3, column: 6 } },
		{ start: { line: 3, column: 8 }, end: { line: 3, column: 12 } },
	]);
	expect(
		(tree.body as SyntaxNode[]).map((node) => node.expression.loc),
	).toStrictEqual([
		{ start: { line: 1, column: 7 }, end: { line: 1, column: 10 } },
		{ start: { line: 3, column: 2 }, end: { line: 3, column: 5 } },
		{ start: { line: 3, column: 8 }, end: { line: 3, column: 11 } },
	]);
	for (const [text, end] of [
		["", { line: 1, column: 0 }],
		["one;\n", { line: 2, column: 0 }],
		["one;\r\n\n", { line: 3, column: 0 }],
	] as const) {
		expect(
			syntaxTree({
				kind: "JS_MODULE",
				text,
				items: [],
			} as unknown as NativeNode).loc,
		).toStrictEqual({
			start: { line: 1, column: 0 },
			end,
		});
	}
});

test("parenthesized sequences retain expression order, locations and parent links", () => {
	const sequence = (left: Input, right: Input): Input => ({
		kind: "JS_SEQUENCE_EXPRESSION",
		text: `${left.text}, ${right.text}`,
		left,
		right,
	});
	const expression = sequence(
		sequence(identifier("one"), identifier("two")),
		identifier("one"),
	);
	const tree = syntaxTree({
		kind: "JS_PARENTHESIZED_EXPRESSION",
		text: `(${expression.text})`,
		expression,
	} as unknown as NativeNode);

	expect(tree.type).toBe("SequenceExpression");
	expect(tree.parent).toBeUndefined();
	expect(tree.range).toStrictEqual([1, 14]);
	expect(tree.children.map((node) => [node.name, node.range])).toStrictEqual([
		["one", [1, 4]],
		["two", [6, 9]],
		["one", [11, 14]],
	]);
	expect(tree.expressions).toHaveLength(tree.children.length);
	for (const [index, child] of tree.children.entries()) {
		expect(tree.expressions[index]).toBe(child);
		expect(child.parent).toBe(tree);
	}
});

function parseAssertion(expression: Input) {
	const tree = syntaxTree({
		kind: "JS_MODULE",
		text: `${expression.text};`,
		items: [statement(expression)],
	} as unknown as NativeNode);
	const [assertion] = tree.body as SyntaxNode[];
	const expressionNode = assertion.expression;
	const call =
		expressionNode.type === "MemberExpression"
			? expressionNode.object
			: expressionNode;
	return parseVitestFnCallWithReason(call, {
		model: { scope: () => undefined, binding: () => undefined },
		nodes: [],
		settings: {},
		report() {},
	});
}

const typeAssertion = () =>
	call(identifier("expectTypeOf"), [identifier("value")]);

test("the parser identifies the modifier and matcher in a type assertion", () => {
	const expression = call(
		member(member(typeAssertion(), "not"), "toEqualTypeOf"),
		[identifier("other")],
	);
	expect(parseAssertion(expression)).toMatchObject({
		type: "expectTypeOf",
		matcher: { name: "toEqualTypeOf" },
		modifiers: [{ name: "not" }],
		args: [{ name: "other" }],
	});
});

test.each([
	["missing matcher", typeAssertion(), "matcher-not-found"],
	[
		"uncalled matcher",
		member(typeAssertion(), "toEqualTypeOf"),
		"matcher-not-called",
	],
	[
		"repeated modifier",
		call(
			member(member(member(typeAssertion(), "not"), "not"), "toEqualTypeOf"),
		),
		"modifier-unknown",
	],
	["called modifier", call(member(typeAssertion(), "not")), "modifier-unknown"],
] as const)(
	"the type assertion parser handles a %s",
	(_, expression, reason) => {
		expect(parseAssertion(expression)).toBe(reason);
	},
);

test("assertion algorithm distinguishes missing, uncalled and invalid matchers", () => {
	expect(
		diagnose(validExpect, [
			statement(call(identifier("expect"), [literal(1)])),
		]),
	).toStrictEqual(["matcherNotFound"]);
	expect(
		diagnose(validExpect, [
			statement(member(call(identifier("expect"), [literal(1)]), "toBe")),
		]),
	).toStrictEqual(["matcherNotCalled"]);
	expect(
		diagnose(validExpect, [statement(assertion(["not", "not"]))]),
	).toStrictEqual(["modifierUnknown"]);
	expect(diagnose(validExpect, [statement(assertion(["not"]))])).toStrictEqual(
		[],
	);
});

test("assertion argument limits retain the configured two-argument contract", () => {
	expect(diagnose(validExpect, [statement(assertion([], []))])).toStrictEqual([
		"notEnoughArgs",
	]);
	expect(
		diagnose(validExpect, [
			statement(assertion([], [literal(1), literal("reason")])),
		]),
	).toStrictEqual([]);
	expect(
		diagnose(validExpect, [
			statement(assertion([], [literal(1), literal(2), literal(3)])),
		]),
	).toStrictEqual(["tooManyArgs"]);
});

test("async assertion algorithm preserves await and return handling", () => {
	expect(
		diagnose(validExpect, [statement(assertion(["resolves"]))]),
	).toStrictEqual(["asyncMustBeAwaited"]);
	expect(
		diagnose(validExpect, [statement(awaited(assertion(["resolves"])))]),
	).toStrictEqual([]);
	expect(
		diagnose(validExpect, [
			statement(registration([returned(assertion(["rejects"]))])),
		]),
	).toStrictEqual([]);
	expect(diagnose(validExpect, [statement(assertion())])).toStrictEqual([]);
});

test("grouped async assertions report a single floating promise", () => {
	const expressions = [assertion(["resolves"]), assertion(["rejects"])];
	const aggregate = call(member(identifier("Promise"), "all"), [
		{
			kind: "JS_ARRAY_EXPRESSION",
			text: `[${expressions.map((node) => node.text).join(",")}]`,
			elements: expressions,
		},
	]);
	expect(diagnose(validExpect, [statement(aggregate)])).toStrictEqual([
		"promisesWithAsyncAssertionsMustBeAwaited",
	]);
	expect(diagnose(validExpect, [statement(awaited(aggregate))])).toStrictEqual(
		[],
	);
});

test("async assertions must account for promise continuations after the matcher", () => {
	const chain = call(member(assertion(["resolves"]), "then"), [
		arrow(literal(1)),
	]);
	expect(diagnose(validExpect, [statement(chain)])).toStrictEqual([
		"asyncMustBeAwaited",
	]);
	expect(diagnose(validExpect, [statement(awaited(chain))])).toStrictEqual([]);
});

test("poll algorithm rejects floating poll and element assertions, accepting await and return", () => {
	const poll = () =>
		call(
			member(
				call(member(identifier("expect"), "poll"), [arrow(literal(1))]),
				"toBe",
			),
			[literal(1)],
		);
	const element = () =>
		call(
			member(
				call(member(identifier("expect"), "element"), [identifier("button")]),
				"toBeVisible",
			),
		);
	expect(diagnose(requireAwaitedExpectPoll, [statement(poll())])).toStrictEqual(
		["notAwaited"],
	);
	expect(
		diagnose(requireAwaitedExpectPoll, [statement(element())]),
	).toStrictEqual(["notAwaited"]);
	expect(
		diagnose(requireAwaitedExpectPoll, [statement(awaited(poll()))]),
	).toStrictEqual([]);
	expect(
		diagnose(requireAwaitedExpectPoll, [
			statement(registration([returned(element())])),
		]),
	).toStrictEqual([]);
	expect(
		diagnose(requireAwaitedExpectPoll, [statement(assertion())]),
	).toStrictEqual([]);
});

test("promise algorithm reports a floating assertion chain inside a test callback", () => {
	const chain = () =>
		call(
			member(
				call(member(identifier("Promise"), "resolve"), [literal(1)]),
				"then",
			),
			[arrow(assertion())],
		);
	expect(
		diagnose(validExpectInPromise, [
			statement(registration([statement(chain())])),
		]),
	).toStrictEqual(["expectInFloatingPromise"]);
	expect(
		diagnose(validExpectInPromise, [
			statement(registration([statement(awaited(chain()))])),
		]),
	).toStrictEqual([]);
	expect(
		diagnose(validExpectInPromise, [
			statement(registration([returned(chain())])),
		]),
	).toStrictEqual([]);
	expect(diagnose(validExpectInPromise, [statement(chain())])).toStrictEqual(
		[],
	);
});

test("promise algorithm keeps ordinary promise work and helper contracts valid", () => {
	const chain = call(
		member(
			call(member(identifier("Promise"), "resolve"), [literal(1)]),
			"then",
		),
		[arrow(literal(2))],
	);
	expect(
		diagnose(validExpectInPromise, [
			statement(registration([statement(chain)])),
		]),
	).toStrictEqual([]);
	const helper = arrow(
		block([
			statement(call(member(identifier("work"), "then"), [arrow(assertion())])),
		]),
	);
	expect(
		diagnose(validExpectInPromise, [
			statement(
				registration([statement(call(identifier("useHelper"), [helper]))]),
			),
		]),
	).toStrictEqual([]);
});

test("promise algorithm tracks whether an assigned assertion promise is consumed", () => {
	const chain = call(member(identifier("work"), "then"), [arrow(assertion())]);
	const declaration = initializedVariable("pending", chain);
	for (const [consumption, expected] of [
		[[], ["expectInFloatingPromise"]],
		[[statement(awaited(identifier("pending")))], []],
		[[returned(identifier("pending"))], []],
		[
			[
				returned(
					call(member(identifier("Promise"), "resolve"), [
						identifier("pending"),
					]),
				),
			],
			[],
		],
		[[returned(identifier("unrelated"))], ["expectInFloatingPromise"]],
		...(
			[
				["pending", []],
				["unrelated", ["expectInFloatingPromise"]],
			] as const
		).map(
			([name, expected]) =>
				[
					[
						returned(
							call(member(identifier("Promise"), "all"), [
								{
									kind: "JS_ARRAY_EXPRESSION",
									text: `[${name}]`,
									elements: [identifier(name)],
								},
							]),
						),
					],
					expected,
				] as const,
		),
	] as const) {
		expect(
			diagnose(validExpectInPromise, [
				statement(registration([declaration, ...consumption])),
			]),
		).toStrictEqual(expected);
	}
});

test("promise tracking continues after chaining but stops after replacement", () => {
	const initial = call(member(identifier("work"), "then"), [
		arrow(assertion()),
	]);
	const declaration = initializedVariable("pending", initial, "let");
	const pending = identifier("pending");
	const assignment = (right: Input): Input => ({
		kind: "JS_ASSIGNMENT_EXPRESSION",
		text: `pending=${right.text}`,
		left: { kind: "JS_IDENTIFIER_ASSIGNMENT", text: "pending" },
		right,
	});
	const sameChain = call(member(pending, "then"), [arrow(literal(1))]);
	const followingAwait = statement(awaited(pending));
	const check = (right: Input) =>
		diagnose(validExpectInPromise, [
			statement(
				registration([
					declaration,
					statement(assignment(right)),
					followingAwait,
				]),
			),
		]);

	expect(check(sameChain)).toStrictEqual([]);
	expect(check(identifier("replacement"))).toStrictEqual([
		"expectInFloatingPromise",
	]);
});

test("an await nested in a call argument array consumes the matching promise", () => {
	const initial = call(member(identifier("work"), "then"), [
		arrow(assertion()),
	]);
	const declaration = initializedVariable("pending", initial);
	const array = (element: Input): Input => ({
		kind: "JS_ARRAY_EXPRESSION",
		text: `[${element.text}]`,
		elements: [element],
	});
	const check = (name: string) => {
		const consume = call(identifier("consume"), [
			array(array(awaited(identifier(name)))),
		]);
		return diagnose(validExpectInPromise, [
			statement(registration([declaration, statement(consume)])),
		]);
	};

	expect(check("pending")).toStrictEqual([]);
	expect(check("unrelated")).toStrictEqual(["expectInFloatingPromise"]);
});

test("retry algorithm rejects registration overrides while accepting application options", () => {
	const options = () => object([property("retry", literal(3))]);
	expect(
		diagnose(noRetries, [
			statement(
				call(identifier("test"), [
					literal("case"),
					options(),
					arrow(block([])),
				]),
			),
		]),
	).toStrictEqual(["retry"]);
	expect(
		diagnose(noRetries, [
			statement(call(identifier("request"), [literal("case"), options()])),
		]),
	).toStrictEqual([]);
	expect(
		diagnose(noRetries, [
			statement(
				call(identifier("test"), [
					literal("case"),
					object([property("timeout", literal(3))]),
					arrow(block([])),
				]),
			),
		]),
	).toStrictEqual([]);
});

test("retry algorithm follows literal spreads without applying flag-value semantics", () => {
	const options = object([
		{
			kind: "JS_SPREAD",
			text: "...{retry:0}",
			argument: object([property("retry", literal(0))]),
		},
	]);
	expect(
		diagnose(noRetries, [
			statement(
				call(identifier("test"), [literal("case"), options, arrow(block([]))]),
			),
		]),
	).toStrictEqual(["retry"]);
});

function required<T>(value: T): NonNullable<T> {
	if (value === null || value === undefined)
		throw new Error("Expected a required test value");
	return value;
}
test.each([
	[
		"named function declaration",
		"JS_FUNCTION_DECLARATION",
		"FunctionDeclaration",
		"function run(value) {}",
	],
	[
		"anonymous function",
		"JS_FUNCTION_EXPRESSION",
		"FunctionExpression",
		"function(value) {}",
	],
	[
		"bare arrow parameter",
		"JS_ARROW_FUNCTION_EXPRESSION",
		"ArrowFunctionExpression",
		"value => {}",
	],
	[
		"parenthesized arrow parameter",
		"JS_ARROW_FUNCTION_EXPRESSION",
		"ArrowFunctionExpression",
		"(value) => {}",
	],
] as const)("projects a %s", (_, kind, type, text) => {
	const binding = { kind: "JS_IDENTIFIER_BINDING", text: "value" };
	const parameters =
		text === "value => {}"
			? binding
			: {
					kind: "JS_PARAMETERS",
					items: [{ kind: "JS_FORMAL_PARAMETER", text: "value", binding }],
				};
	const body = block([]);
	const tree = syntaxTree({
		kind,
		text,
		id:
			kind === "JS_FUNCTION_DECLARATION"
				? { kind: "JS_IDENTIFIER_BINDING", text: "run" }
				: undefined,
		parameters,
		body,
	} as unknown as NativeNode);
	expect(tree.type).toBe(type);
	expect(tree.params).toHaveLength(1);
	expect(tree.params[0]).toMatchObject({ name: "value" });
	expect(tree.params[0].parent).toBe(tree);
});

test.each([
	[
		"JS_CONSTRUCTOR_CLASS_MEMBER",
		"MethodDefinition",
		"constructor",
		"constructor(value) {}",
	],
	["JS_METHOD_OBJECT_MEMBER", "Property", "ordinary", "[key](value) {}"],
	[
		"JS_SETTER_CLASS_MEMBER",
		"MethodDefinition",
		"setter",
		"set [key](value) {}",
	],
	["JS_GETTER_OBJECT_MEMBER", "Property", "getter", "get [key]() {}"],
] as const)(
	"projects a %s with its own function boundary",
	(kind, type, form, text) => {
		const binding = { kind: "JS_IDENTIFIER_BINDING", text: "value" };
		const parameter = { kind: "JS_FORMAL_PARAMETER", text: "value", binding };
		const body = block([]);
		const parameters =
			form === "constructor"
				? { kind: "JS_CONSTRUCTOR_PARAMETERS", parameters: [parameter] }
				: form === "ordinary"
					? { kind: "JS_PARAMETERS", items: [parameter] }
					: undefined;
		const name =
			form === "constructor"
				? undefined
				: {
						kind: "JS_COMPUTED_MEMBER_NAME",
						text: "[key]",
						expression: identifier("key"),
					};
		const tree = syntaxTree({
			kind,
			text,
			name,
			body,
			parameters,
			parameter: form === "setter" ? parameter : undefined,
		} as unknown as NativeNode);
		expect(tree.type).toBe(type);
		expect(tree.computed).toBe(form !== "constructor");
		const fn = tree.children.at(-1);
		expect(fn).toMatchObject({ type: "FunctionExpression" });
		expect(fn?.parent).toBe(tree);
		expect(fn?.params.map((arg) => arg.name)).toEqual(
			form === "getter" ? [] : ["value"],
		);
		for (const child of fn?.children ?? []) expect(child.parent).toBe(fn);
	},
);

test.each([
	["JS_ASSIGNMENT_EXPRESSION", "AssignmentExpression", "="],
	["JS_LOGICAL_EXPRESSION", "LogicalExpression", "&&"],
	["JS_BINARY_EXPRESSION", "BinaryExpression", "+"],
] as const)(
	"preserves operands and operator for %s",
	(kind, type, operator) => {
		const tree = syntaxTree({
			kind,
			text: `left ${operator} right`,
			operatorToken: operator,
			left:
				kind === "JS_ASSIGNMENT_EXPRESSION"
					? { kind: "JS_IDENTIFIER_ASSIGNMENT", text: "left" }
					: identifier("left"),
			right: identifier("right"),
		} as unknown as NativeNode);
		expect(tree).toMatchObject({ type, operator });
		expect(tree.children.map((node) => node.name)).toEqual(["left", "right"]);
	},
);

test.each([
	["TS_AS_EXPRESSION", "TSAsExpression", "value as number"],
	["TS_TYPE_ASSERTION_EXPRESSION", "TSTypeAssertion", "<number>value"],
	["TS_NON_NULL_ASSERTION_EXPRESSION", "TSNonNullExpression", "value!"],
	["TS_SATISFIES_EXPRESSION", "TSNonNullExpression", "value satisfies number"],
] as const)("keeps the operand of %s traversable", (kind, type, text) => {
	const tree = syntaxTree({
		kind,
		text,
		expression: identifier("value"),
	} as unknown as NativeNode);
	expect(tree.type).toBe(type);
	expect(tree.children).toEqual([tree.expression]);
	expect(tree.expression.name).toBe("value");
});

test.each([undefined, identifier("tag")])(
	"retains raw and empty template chunks with tag %s",
	(tag) => {
		const expression = identifier("value");
		const tree = syntaxTree({
			kind: "JS_TEMPLATE_EXPRESSION",
			text: tag ? "tag`raw${value}`" : "`raw${value}`",
			tag,
			elements: [
				{ kind: "JS_TEMPLATE_CHUNK_ELEMENT", text: "raw" },
				{ kind: "JS_TEMPLATE_ELEMENT", text: "${value}", expression },
			],
		} as unknown as NativeNode);
		expect(tree.type).toBe(
			tag ? "TaggedTemplateExpression" : "TemplateLiteral",
		);
		expect(tree.quasis.map((quasi) => quasi.value.raw)).toEqual(["raw", ""]);
		expect(tree.expressions.map((node) => node.name)).toEqual(["value"]);
		expect(tree.children.map((node) => node.name)).toEqual(
			tag ? ["tag", "value"] : ["value"],
		);
	},
);

test.each([
	["JS_PROPERTY_OBJECT_MEMBER", "name", "value", false],
	["JS_OBJECT_BINDING_PATTERN_PROPERTY", "member", "pattern", false],
	["JS_PROPERTY_OBJECT_MEMBER", "name", "value", true],
] as const)(
	"projects the key and value of %s",
	(kind, keyField, valueField, computed) => {
		const key = { kind: "JS_LITERAL_MEMBER_NAME", text: "field" };
		const name = computed
			? {
					kind: "JS_COMPUTED_MEMBER_NAME",
					text: "[field]",
					expression: identifier("field"),
				}
			: key;
		const tree = syntaxTree({
			kind,
			text: computed ? "[field]: value" : "field: value",
			[keyField]: name,
			[valueField]:
				valueField === "pattern"
					? { kind: "JS_IDENTIFIER_BINDING", text: "value" }
					: identifier("value"),
		} as unknown as NativeNode);
		expect(tree).toMatchObject({
			type: "Property",
			computed,
			key: { name: "field" },
			value: { name: "value" },
		});
	},
);

test.each([
	["JS_SHORTHAND_PROPERTY_OBJECT_MEMBER", "name"],
	["JS_OBJECT_BINDING_PATTERN_SHORTHAND_PROPERTY", "identifier"],
] as const)("projects shorthand key and value for %s", (kind, field) => {
	const name = {
		kind:
			field === "identifier"
				? "JS_IDENTIFIER_BINDING"
				: "JS_REFERENCE_IDENTIFIER",
		text: "value",
	};
	const tree = syntaxTree({
		kind,
		text: "value",
		[field]: name,
	} as unknown as NativeNode);
	expect(tree.key.name).toBe("value");
	expect(tree.value).toMatchObject({ name: "value" });
	expect(tree.children).toHaveLength(2);
});

test("visits parent entry, children, and parent exit in source order", () => {
	const tree = syntaxTree({
		kind: "JS_MODULE",
		text: "first; second;",
		items: [statement(identifier("first")), statement(identifier("second"))],
	} as unknown as NativeNode);
	const visited: string[] = [];
	const visitor = {
		Program() {
			expect(this).toBe(visitor);
			visited.push("enter");
		},
		Identifier: (node: SyntaxNode) => visited.push(node.name),
		"Program:exit": () => visited.push("exit"),
	};
	visitSyntax(tree, visitor);
	expect(visited).toEqual(["enter", "first", "second", "exit"]);
});
