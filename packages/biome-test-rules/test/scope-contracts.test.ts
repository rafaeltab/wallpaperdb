import type { Scope } from "@biomejs/runtime/plugin";
import { expect, test } from "vitest";
import { resolveScope } from "../src/scope.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

function scope(declaration?: object, parent?: Scope) {
	return {
		parent: () => parent,
		getBinding: (name: string) =>
			name === "check" && declaration
				? { syntax: () => declaration }
				: undefined,
	} as unknown as Scope;
}

const importClause = {
	kind: "JS_IMPORT_NAMED_CLAUSE",
	source: { text: "'vitest'" },
};
const imported = {
	parent: {
		kind: "JS_NAMED_IMPORT_SPECIFIER",
		name: { kind: "JS_NAME", text: "expect" },
	},
	ancestors: () => [importClause],
};

test(
	"an empty inner scope resolves the aliased import from its parent",
	functionalDetailTests,
	() => {
		expect(
			resolveScope(scope(undefined, scope(imported)), "check"),
		).toStrictEqual({
			source: "vitest",
			imported: "expect",
			local: "check",
		});
	},
);

test(
	"a local binding shadows an imported assertion with the same name",
	functionalDetailTests,
	() => {
		const local = {
			parent: { kind: "JS_VARIABLE_DECLARATOR" },
			ancestors: () => [],
		};
		expect(resolveScope(scope(local, scope(imported)), "check")).toBe("local");
	},
);

function bindings(declarations: Record<string, object>) {
	return {
		parent: () => undefined,
		getBinding: (name: string) => {
			const declaration = declarations[name];
			return declaration && { syntax: () => declaration };
		},
	} as unknown as Scope;
}

function declaration(parent: object | undefined, ...ancestors: object[]) {
	return { parent, ancestors: () => ancestors };
}

test.each([
	[
		"aliased",
		imported.parent,
		importClause,
		{ source: "vitest", imported: "expect", local: "check" },
	],
	[
		"shorthand",
		{ kind: "JS_SHORTHAND_NAMED_IMPORT_SPECIFIER" },
		importClause,
		{ source: "vitest", imported: "check", local: "check" },
	],
	[
		"type-only",
		imported.parent,
		{ ...importClause, typeToken: "type" },
		"local",
	],
	[
		"quoted name",
		{ ...imported.parent, name: { text: "'expect'" } },
		importClause,
		"local",
	],
	[
		"missing alias name",
		{ kind: "JS_NAMED_IMPORT_SPECIFIER" },
		importClause,
		"local",
	],
	[
		"unsupported namespace",
		{ kind: "JS_NAMESPACE_IMPORT_SPECIFIER" },
		{ ...importClause, kind: "JS_IMPORT_COMBINED_CLAUSE" },
		"local",
	],
] as const)(
	"classifies a %s import binding",
	functionalDetailTests,
	(_, parent, clause, expected) => {
		expect(
			resolveScope(scope(declaration(parent, clause)), "check"),
		).toStrictEqual(expected);
	},
);

const bindingIdentifier = { kind: "JS_IDENTIFIER_BINDING", text: "check" };
const parameter = { kind: "JS_FORMAL_PARAMETER", binding: bindingIdentifier };
const plainCall = (name: string) => ({
	kind: "JS_CALL_EXPRESSION",
	callee: { kind: "JS_IDENTIFIER_EXPRESSION", text: name },
});
const memberCall = {
	kind: "JS_CALL_EXPRESSION",
	callee: { kind: "JS_STATIC_MEMBER_EXPRESSION" },
};

test.each([
	[
		"bare arrow parameter in test",
		bindingIdentifier,
		plainCall("test"),
		"testContext",
	],
	[
		"parenthesized function parameter in test",
		{ kind: "JS_PARAMETERS", items: [parameter] },
		plainCall("it"),
		"testContext",
	],
	["application callback", bindingIdentifier, plainCall("publish"), "local"],
	["member invocation", bindingIdentifier, memberCall, "local"],
	["no enclosing call", bindingIdentifier, undefined, "local"],
] as const)(
	"resolves the context of a %s",
	functionalDetailTests,
	(_, parameters, call, expected) => {
		const fn = {
			kind: "JS_ARROW_FUNCTION_EXPRESSION",
			parameters,
			parent: call
				? { kind: "JS_CALL_ARGUMENT_LIST", parent: call }
				: undefined,
		};
		const decl =
			parameters === bindingIdentifier
				? declaration(fn, fn)
				: declaration(parameter, parameter, fn);
		expect(resolveScope(scope(decl), "check")).toBe(expected);
	},
);

test.each([
	[
		"first named property",
		{ kind: "JS_OBJECT_BINDING_PATTERN_PROPERTY", member: { text: "check" } },
		"testContext",
	],
	[
		"first shorthand property",
		{
			kind: "JS_OBJECT_BINDING_PATTERN_SHORTHAND_PROPERTY",
			identifier: { text: "check" },
		},
		"testContext",
	],
	[
		"different first property",
		{
			kind: "JS_OBJECT_BINDING_PATTERN_PROPERTY",
			member: { text: "unrelated" },
		},
		"local",
	],
] as const)(
	"looks up the %s of a destructured callback",
	functionalDetailTests,
	(_, property, expected) => {
		const formal = {
			kind: "JS_FORMAL_PARAMETER",
			binding: {
				kind: "JS_OBJECT_BINDING_PATTERN",
				properties: [property],
			},
		};
		const fn = {
			kind: "JS_FUNCTION_EXPRESSION",
			parameters: { kind: "JS_PARAMETERS", items: [formal] },
		};
		expect(
			resolveScope(scope(declaration(property, formal, fn)), "check"),
		).toBe(expected);
	},
);

test.each([
	[
		"test import",
		"extend",
		"base",
		"test",
		{ source: "vitest", imported: "test", local: "check" },
	],
	["ordinary import", "extend", "base", "expect", "local"],
	["other member", "bind", "base", "test", "local"],
	["self reference", "extend", "check", "test", "local"],
] as const)(
	"classifies an extension of a %s",
	functionalDetailTests,
	(_, key, name, importedName, expected) => {
		const initializer = {
			expression: {
				kind: "JS_CALL_EXPRESSION",
				callee: {
					kind: "JS_STATIC_MEMBER_EXPRESSION",
					member: { text: key },
					object: { text: name },
				},
			},
		};
		const base = declaration(
			{ ...imported.parent, name: { kind: "JS_NAME", text: importedName } },
			importClause,
		);
		const model = bindings({
			check: declaration({ kind: "JS_VARIABLE_DECLARATOR", initializer }),
			base,
		});
		expect(resolveScope(model, "check")).toStrictEqual(expected);
	},
);

const source = { kind: "JS_STRING_LITERAL_EXPRESSION", text: "'vitest'" };
const template = {
	kind: "JS_TEMPLATE_EXPRESSION",
	elements: [{ kind: "JS_TEMPLATE_CHUNK_ELEMENT", text: "vitest" }],
};
const requireCall = (source: object) => ({
	...plainCall("require"),
	arguments: { args: [source] },
});
const awaitedImport = (source: object) => ({
	kind: "JS_AWAIT_EXPRESSION",
	argument: {
		kind: "JS_IMPORT_CALL_EXPRESSION",
		arguments: { args: [source] },
	},
});
const resolved = { source: "vitest", imported: "expect", local: "check" };

test.each([
	["require and a literal", requireCall(source), false, resolved],
	["awaited import and raw template", awaitedImport(template), true, resolved],
	[
		"dynamic specifier",
		requireCall({ kind: "JS_IDENTIFIER_EXPRESSION", text: "target" }),
		false,
		"local",
	],
	[
		"ordinary function",
		{ ...plainCall("load"), arguments: { args: [source] } },
		false,
		"local",
	],
	[
		"ordinary awaited call",
		{ kind: "JS_AWAIT_EXPRESSION", argument: plainCall("load") },
		false,
		"local",
	],
	[
		"tagged template",
		requireCall({ ...template, tag: { kind: "JS_IDENTIFIER_EXPRESSION" } }),
		false,
		"local",
	],
	[
		"template interpolation",
		requireCall({ ...template, elements: [{ kind: "JS_TEMPLATE_ELEMENT" }] }),
		false,
		"local",
	],
] as const)(
	"classifies destructuring from %s",
	functionalDetailTests,
	(_, expression, computed, expected) => {
		const name = { kind: "JS_NAME", text: "expect" };
		const member = computed
			? {
					kind: "JS_COMPUTED_MEMBER_NAME",
					expression: {
						kind: "JS_STRING_LITERAL_EXPRESSION",
						text: "'expect'",
					},
				}
			: name;
		const property = { kind: "JS_OBJECT_BINDING_PATTERN_PROPERTY", member };
		const declarator = {
			kind: "JS_VARIABLE_DECLARATOR",
			initializer: { expression },
		};
		expect(
			resolveScope(scope(declaration(property, declarator)), "check"),
		).toStrictEqual(expected);
	},
);
