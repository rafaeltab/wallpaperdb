import type { RuleContext } from "@biomejs/runtime/plugin";
import { beforeEach, expect, test } from "vitest";
import { diagnostics, loadRules } from "./biome-boundary.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const rules = await loadRules();

beforeEach(() => {
	diagnostics.length = 0;
});

function context(filePath: string): RuleContext {
	return { filePath } as RuleContext;
}

const importClause = (
	name: string,
	source = '"@wallpaperdb/vitest-config"',
) => ({
	kind: "JS_IMPORT_NAMED_CLAUSE",
	source: { valueToken: source },
	namedSpecifiers: {
		specifiers: [
			{
				kind: "JS_SHORTHAND_NAMED_IMPORT_SPECIFIER",
				localName: { kind: "JS_IDENTIFIER_BINDING", nameToken: name },
			},
		],
	},
});
const imported = (importClause: object | undefined) => ({
	kind: "JS_IMPORT",
	importClause,
});
const exported = (expression: object | undefined) => ({
	kind: "JS_EXPORT",
	exportClause: { kind: "JS_EXPORT_DEFAULT_EXPRESSION_CLAUSE", expression },
});
const called = (name: string) => ({
	kind: "JS_CALL_EXPRESSION",
	callee: { kind: "JS_IDENTIFIER_EXPRESSION", name: { valueToken: name } },
});

test.each([
	[
		"workspace native helper",
		"apps/api/vitest.config.ts",
		importClause("defineNativeConfig"),
		called("defineNativeConfig"),
		true,
	],
	[
		"Web helper in the Web workspace",
		"apps\\web\\vitest.config.ts",
		importClause("defineWebConfig"),
		called("defineWebConfig"),
		true,
	],
	[
		"Web helper in another workspace",
		"apps/api/vitest.config.ts",
		importClause("defineWebConfig"),
		called("defineWebConfig"),
		false,
	],
	[
		"helper from another module",
		"vitest.config.ts",
		importClause("defineNativeConfig", '"elsewhere"'),
		called("defineNativeConfig"),
		false,
	],
	[
		"type-only import",
		"vitest.config.ts",
		{ ...importClause("defineNativeConfig"), typeToken: "type" },
		called("defineNativeConfig"),
		false,
	],
	[
		"import without specifiers",
		"vitest.config.ts",
		{ ...importClause("defineNativeConfig"), namedSpecifiers: undefined },
		called("defineNativeConfig"),
		false,
	],
	[
		"missing import clause",
		"vitest.config.ts",
		undefined,
		called("defineNativeConfig"),
		false,
	],
	[
		"non-call export",
		"vitest.config.ts",
		importClause("defineNativeConfig"),
		{ kind: "JS_OBJECT_EXPRESSION" },
		false,
	],
	[
		"missing default expression",
		"vitest.config.ts",
		importClause("defineNativeConfig"),
		undefined,
		false,
	],
	[
		"member call",
		"vitest.config.ts",
		importClause("defineNativeConfig"),
		{
			kind: "JS_CALL_EXPRESSION",
			callee: { kind: "JS_STATIC_MEMBER_EXPRESSION" },
		},
		false,
	],
] as const)(
	"checks the default config export with %s",
	functionalDetailTests,
	(_, filePath, clause, expression, accepted) => {
		const module = {
			kind: "JS_MODULE",
			items: [imported(clause), { kind: "JS_EXPORT" }, exported(expression)],
		};
		rules.requireNativeVitestConfig.run(
			module as unknown as Parameters<
				typeof rules.requireNativeVitestConfig.run
			>[0],
			context(filePath),
		);
		if (accepted) expect(diagnostics).toEqual([]);
		else {
			expect(diagnostics).toEqual([
				expect.objectContaining({
					severity: "error",
					message: expect.stringContaining("requireNativeVitestConfig:"),
				}),
			]);
			expect(diagnostics[0].node).toBe(module);
		}
	},
);

test.each([
	[
		"quoted property",
		"JS_PROPERTY_OBJECT_MEMBER",
		{ kind: "JS_LITERAL_MEMBER_NAME", value: "'nodeLoader'" },
		true,
	],
	[
		"shorthand property",
		"JS_SHORTHAND_PROPERTY_OBJECT_MEMBER",
		{ kind: "JS_REFERENCE_IDENTIFIER", valueToken: "viteModuleRunner" },
		true,
	],
	[
		"static computed property",
		"JS_PROPERTY_OBJECT_MEMBER",
		{
			kind: "JS_COMPUTED_MEMBER_NAME",
			expression: {
				kind: "JS_STRING_LITERAL_EXPRESSION",
				valueToken: '"nodeLoader"',
			},
		},
		true,
	],
	[
		"dynamic computed property",
		"JS_PROPERTY_OBJECT_MEMBER",
		{
			kind: "JS_COMPUTED_MEMBER_NAME",
			expression: { kind: "JS_IDENTIFIER_EXPRESSION" },
		},
		false,
	],
	[
		"ordinary property",
		"JS_PROPERTY_OBJECT_MEMBER",
		{ kind: "JS_LITERAL_MEMBER_NAME", value: "pool" },
		false,
	],
	["missing property name", "JS_PROPERTY_OBJECT_MEMBER", undefined, false],
] as const)(
	"checks runner overrides in a %s",
	functionalDetailTests,
	(_, kind, name, rejected) => {
		const member = { kind, name };
		rules.noVitestRunnerOverride.run(
			member as unknown as Parameters<
				typeof rules.noVitestRunnerOverride.run
			>[0],
			context("vitest.config.ts"),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(member);
			expect(diagnostics[0].severity).toBe("error");
		}
	},
);

const sync = { kind: "JS_IDENTIFIER_EXPRESSION" };
const awaited = { kind: "JS_AWAIT_EXPRESSION" };
const delegated = { kind: "JS_YIELD_EXPRESSION", argument: { starToken: "*" } };
const conditional = (
	consequent: object | undefined,
	alternate: object | undefined,
) => ({
	kind: "JS_CONDITIONAL_EXPRESSION",
	consequent,
	alternate,
});
const parens = (expression: object) => ({
	kind: "JS_PARENTHESIZED_EXPRESSION",
	expression,
});

test.each([
	["both await", conditional(parens(parens(awaited)), awaited), true],
	["both delegated yield", conditional(delegated, delegated), true],
	["different suspension", conditional(awaited, delegated), false],
	[
		"ordinary yield",
		conditional(delegated, { kind: "JS_YIELD_EXPRESSION", argument: {} }),
		false,
	],
	["one arm is synchronous", conditional(sync, awaited), false],
	["absent initializer", undefined, false],
	["not a conditional", sync, false],
] as const)(
	"checks split suspension with %s",
	functionalDetailTests,
	(_, expression, rejected) => {
		const input = {
			kind: "JS_VARIABLE_DECLARATOR",
			initializer: expression ? { expression } : undefined,
		};
		rules.noSplitSuspensionInInitializer.run(
			input as unknown as Parameters<
				typeof rules.noSplitSuspensionInInitializer.run
			>[0],
			context("src/example.ts"),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(expression);
			expect(diagnostics[0].severity).toBe("warning");
		}
	},
);

test.each([
	[
		"mixed await",
		conditional(awaited, sync),
		{ kind: "JS_IF_STATEMENT" },
		true,
	],
	[
		"explicit else",
		conditional(awaited, sync),
		{ kind: "JS_IF_STATEMENT", elseClause: {} },
		false,
	],
	[
		"unrelated next statement",
		conditional(awaited, sync),
		{ kind: "JS_EXPRESSION_STATEMENT" },
		false,
	],
	[
		"both await",
		conditional(awaited, awaited),
		{ kind: "JS_IF_STATEMENT" },
		false,
	],
	[
		"missing alternate",
		conditional(awaited, undefined),
		{ kind: "JS_IF_STATEMENT" },
		false,
	],
] as const)(
	"checks the adjacent guard with %s",
	functionalDetailTests,
	(_, expression, guard, rejected) => {
		const previous = {
			kind: "JS_VARIABLE_STATEMENT",
			declaration: { declarators: [{ initializer: { expression } }] },
		};
		const list = {
			children: () => [{ kind: "JS_EXPRESSION_STATEMENT" }, previous, guard],
		};
		rules.noMixedAwaitBeforeImplicitElse.run(
			list as unknown as Parameters<
				typeof rules.noMixedAwaitBeforeImplicitElse.run
			>[0],
			context("src/example.ts"),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(guard);
			expect(diagnostics[0].severity).toBe("warning");
		}
	},
);

const constType = {
	kind: "TS_REFERENCE_TYPE",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken: "const" },
};
const genericConstType = {
	kind: "TS_REFERENCE_TYPE",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken: "const" },
	typeArguments: { kind: "TS_TYPE_ARGUMENTS" },
};
const unknownType = { kind: "TS_UNKNOWN_TYPE" };
const parenthesizedUnknownType = {
	kind: "TS_PARENTHESIZED_TYPE",
	ty: unknownType,
};
const referenceType = (name: string) => ({
	kind: "TS_REFERENCE_TYPE",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken: name },
});

test.each([
	[
		"unchecked as Type expression",
		"TS_AS_EXPRESSION",
		referenceType("User"),
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"as any expression",
		"TS_AS_EXPRESSION",
		{ kind: "TS_ANY_TYPE" },
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"as const expression",
		"TS_AS_EXPRESSION",
		constType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"generic const type reference",
		"TS_AS_EXPRESSION",
		genericConstType,
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"as unknown widening expression",
		"TS_AS_EXPRESSION",
		unknownType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"as (unknown) parenthesized widening",
		"TS_AS_EXPRESSION",
		parenthesizedUnknownType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"angle-bracket assertion to type",
		"TS_TYPE_ASSERTION_EXPRESSION",
		referenceType("User"),
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"angle-bracket const assertion",
		"TS_TYPE_ASSERTION_EXPRESSION",
		constType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"angle-bracket unknown assertion",
		"TS_TYPE_ASSERTION_EXPRESSION",
		unknownType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"as assignment to type",
		"TS_AS_ASSIGNMENT",
		referenceType("User"),
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"as assignment to unknown",
		"TS_AS_ASSIGNMENT",
		unknownType,
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"angle-bracket assignment to unknown",
		"TS_TYPE_ASSERTION_ASSIGNMENT",
		unknownType,
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"missing target type node",
		"TS_AS_EXPRESSION",
		undefined,
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"vendored crap-typescript-core source (POSIX)",
		"TS_AS_EXPRESSION",
		referenceType("User"),
		"/repo/packages/crap-typescript-core/src/utils.ts",
		false,
	],
	[
		"vendored istanbul-lib-coverage source (Windows)",
		"TS_AS_EXPRESSION",
		referenceType("User"),
		"C:\\repo\\packages\\istanbul-lib-coverage\\src\\coverage.ts",
		false,
	],
	[
		"non-vendored config in crap-typescript-core",
		"TS_AS_EXPRESSION",
		referenceType("User"),
		"packages/crap-typescript-core/vitest.config.ts",
		true,
	],
] as const)(
	"checks noTypeAssertion for %s",
	functionalDetailTests,
	(_, kind, ty, filePath, rejected) => {
		const assertion = { kind, ty };
		rules.noTypeAssertion.run(
			assertion as unknown as Parameters<typeof rules.noTypeAssertion.run>[0],
			context(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(assertion);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("noTypeAssertion:");
			expect(diagnostics[0].message).toContain(
				"biome-ignore lint/plugin/noTypeAssertion:",
			);
		}
	},
);
