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

const identifier = (name: string) => ({
	kind: "JS_IDENTIFIER_EXPRESSION",
	name: { valueToken: name },
});
const stringLiteral = (value: string) => ({
	kind: "JS_STRING_LITERAL_EXPRESSION",
	valueToken: JSON.stringify(value),
});
const parens = (expression: object) => ({
	kind: "JS_PARENTHESIZED_EXPRESSION",
	expression,
});
const staticMember = (object: object, property: string) => ({
	kind: "JS_STATIC_MEMBER_EXPRESSION",
	object,
	member: { kind: "JS_NAME", valueToken: property },
});
const computedMember = (object: object, member: object) => ({
	kind: "JS_COMPUTED_MEMBER_EXPRESSION",
	object,
	member,
});
const callExpr = (callee: object | undefined, args: readonly object[]) => ({
	kind: "JS_CALL_EXPRESSION",
	callee,
	arguments: { args },
});
const classNode = (
	kind:
		| "JS_CLASS_DECLARATION"
		| "JS_CLASS_EXPORT_DEFAULT_DECLARATION"
		| "JS_CLASS_EXPRESSION",
	superClass: object | undefined,
	members: readonly object[] = [],
) => ({
	kind,
	extendsClause:
		superClass === undefined
			? undefined
			: { kind: "JS_EXTENDS_CLAUSE", superClass },
	members,
});
const classProperty = (
	name: object,
	modifiers: readonly object[] = [],
	propertyAnnotation?: object,
) => ({
	kind: "JS_PROPERTY_CLASS_MEMBER",
	modifiers,
	name,
	propertyAnnotation,
});
const literalMemberName = (value: string) => ({
	kind: "JS_LITERAL_MEMBER_NAME",
	value,
});
const computedMemberName = (expression: object) => ({
	kind: "JS_COMPUTED_MEMBER_NAME",
	expression,
});
const readonlyMod = { kind: "TS_READONLY_MODIFIER", modifierToken: "readonly" };
const staticMod = { kind: "JS_STATIC_MODIFIER", modifierToken: "static" };
const accessibilityMod = (
	modifierToken: "public" | "private" | "protected",
) => ({
	kind: "TS_ACCESSIBILITY_MODIFIER",
	modifierToken,
});

test.each([
	[
		"untagged Error subclass declaration in capability",
		classNode("JS_CLASS_DECLARATION", identifier("Error")),
		"apps/asset/src/capabilities/sources/implementation.ts",
		true,
	],
	[
		"untagged globalThis.Error subclass in adapter",
		classNode(
			"JS_CLASS_DECLARATION",
			staticMember(identifier("globalThis"), "Error"),
		),
		"apps/user/src/adapters/profiles/index.ts",
		true,
	],
	[
		"untagged parenthesized Error subclass in Factory platform",
		classNode("JS_CLASS_DECLARATION", parens(identifier("Error"))),
		"packages/factory-platform/src/mcp-credential.ts",
		true,
	],
	[
		"untagged globalThis['Error'] subclass in Factory adapter",
		classNode(
			"JS_CLASS_DECLARATION",
			computedMember(identifier("globalThis"), stringLiteral("Error")),
		),
		"packages/factory-adapter-t3/src/runtime.ts",
		true,
	],
	[
		"untagged export default Error subclass",
		classNode("JS_CLASS_EXPORT_DEFAULT_DECLARATION", identifier("Error")),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"untagged Error subclass expression",
		classNode("JS_CLASS_EXPRESSION", identifier("Error")),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"Error subclass with mutable _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(literalMemberName("_tag")),
		]),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"Error subclass with static readonly _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(literalMemberName("_tag"), [staticMod, readonlyMod]),
		]),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"Error subclass with private readonly _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(literalMemberName("_tag"), [
				accessibilityMod("private"),
				readonlyMod,
			]),
		]),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"Error subclass with protected readonly _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(literalMemberName("_tag"), [
				accessibilityMod("protected"),
				readonlyMod,
			]),
		]),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"Error subclass with optional readonly _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(literalMemberName("_tag"), [readonlyMod], {
				kind: "TS_OPTIONAL_PROPERTY_ANNOTATION",
			}),
		]),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"Error subclass with dynamic computed _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(computedMemberName(identifier("tagKey")), [readonlyMod]),
		]),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"Error subclass with non-_tag readonly property and method",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			{ kind: "JS_METHOD_CLASS_MEMBER" },
			classProperty(literalMemberName("code"), [readonlyMod]),
		]),
		"apps/asset/src/adapters/sources/index.ts",
		true,
	],
	[
		"tagged Error subclass with readonly _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(literalMemberName("_tag"), [readonlyMod]),
		]),
		"apps/asset/src/adapters/sources/rendition-worker.mts",
		false,
	],
	[
		"tagged Error subclass with public readonly _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(literalMemberName("_tag"), [
				accessibilityMod("public"),
				readonlyMod,
			]),
		]),
		"apps/asset/src/adapters/sources/rendition-worker.mts",
		false,
	],
	[
		"tagged globalThis.Error subclass with quoted readonly _tag property",
		classNode(
			"JS_CLASS_DECLARATION",
			staticMember(identifier("globalThis"), "Error"),
			[classProperty(literalMemberName("'_tag'"), [readonlyMod])],
		),
		"apps/asset/src/adapters/sources/rendition-worker.mts",
		false,
	],
	[
		"tagged Error subclass with computed string literal readonly _tag property",
		classNode("JS_CLASS_DECLARATION", identifier("Error"), [
			classProperty(computedMemberName(stringLiteral("_tag")), [readonlyMod]),
		]),
		"apps/asset/src/adapters/sources/rendition-worker.mts",
		false,
	],
	[
		"Data.TaggedError subclass",
		classNode(
			"JS_CLASS_DECLARATION",
			callExpr(staticMember(identifier("Data"), "TaggedError"), [
				stringLiteral("DomainFailure"),
			]),
		),
		"apps/asset/src/capabilities/sources/implementation.ts",
		false,
	],
	[
		"Schema.TaggedError subclass",
		classNode(
			"JS_CLASS_DECLARATION",
			callExpr(
				callExpr(staticMember(identifier("Schema"), "TaggedError"), []),
				[stringLiteral("DomainFailure")],
			),
		),
		"apps/asset/src/capabilities/sources/implementation.ts",
		false,
	],
	[
		"non-Error subclass",
		classNode("JS_CLASS_DECLARATION", identifier("BaseFailure")),
		"apps/asset/src/capabilities/sources/implementation.ts",
		false,
	],
	[
		"class without extends clause",
		classNode("JS_CLASS_DECLARATION", undefined),
		"apps/asset/src/capabilities/sources/implementation.ts",
		false,
	],
	[
		"untagged Error subclass in HTTP driving adapter",
		classNode("JS_CLASS_DECLARATION", identifier("Error")),
		"apps/asset/src/http/sources.ts",
		false,
	],
	[
		"untagged Error subclass in frontend apps/web",
		classNode("JS_CLASS_DECLARATION", identifier("Error")),
		"apps/web/src/capabilities/example/handler.ts",
		false,
	],
	[
		"untagged Error subclass in tests",
		classNode("JS_CLASS_DECLARATION", identifier("Error")),
		"apps/user/test/profile-picture-source.test.ts",
		false,
	],
] as const)(
	"checks noPlainError class rule for %s",
	functionalDetailTests,
	(_, node, filePath, rejected) => {
		rules.noPlainError.run(
			node as unknown as Parameters<typeof rules.noPlainError.run>[0],
			context(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(node);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("noPlainError:");
			expect(diagnostics[0].message).toContain("readonly _tag");
		}
	},
);
