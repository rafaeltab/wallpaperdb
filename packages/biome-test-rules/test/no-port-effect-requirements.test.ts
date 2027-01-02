import type { RuleContext } from "@biomejs/runtime/plugin";
import { beforeEach, expect, test } from "vitest";
import { diagnostics, loadRules } from "./biome-boundary.ts";
import { commandTests, functionalDetailTests } from "./helpers/tags.ts";
import { lintRepository } from "./lint.ts";

const rules = await loadRules();

beforeEach(() => {
	diagnostics.length = 0;
});

function context(filePath: string): RuleContext {
	return { filePath } as RuleContext;
}

function refIdentifier(valueToken: string) {
	return { kind: "JS_REFERENCE_IDENTIFIER", valueToken };
}

function qualifiedName(left: string, right: string) {
	return {
		kind: "TS_QUALIFIED_NAME",
		left: refIdentifier(left),
		right: { kind: "JS_NAME", valueToken: right },
	};
}

function refType(name: object, args?: readonly object[], parent?: object) {
	return {
		kind: "TS_REFERENCE_TYPE",
		name,
		typeArguments: args
			? { kind: "TS_TYPE_ARGUMENTS", tsTypeArgumentList: args }
			: undefined,
		parent,
	};
}

const neverType = { kind: "TS_NEVER_TYPE" };
const serviceType = {
	kind: "TS_REFERENCE_TYPE",
	name: refIdentifier("Database"),
};
const interfaceParent = { kind: "TS_INTERFACE_DECLARATION" };
const typeAliasParent = { kind: "TS_TYPE_ALIAS_DECLARATION" };
const objectTypeParent = { kind: "TS_OBJECT_TYPE" };
const functionDeclParent = { kind: "JS_FUNCTION_DECLARATION" };

test.each([
	[
		"Effect.Effect with service requirement in interface",
		refType(
			qualifiedName("Effect", "Effect"),
			[neverType, neverType, serviceType],
			{ kind: "TS_FUNCTION_TYPE", parent: interfaceParent },
		),
		true,
	],
	[
		"bare Effect with service requirement in type alias",
		refType(refIdentifier("Effect"), [neverType, neverType, serviceType], {
			kind: "TS_FUNCTION_TYPE",
			parent: typeAliasParent,
		}),
		true,
	],
	[
		"Effect.Effect with service requirement in inline object type",
		refType(
			qualifiedName("Effect", "Effect"),
			[neverType, neverType, serviceType],
			objectTypeParent,
		),
		true,
	],
	[
		"Effect.Effect with parenthesized service requirement",
		refType(
			qualifiedName("Effect", "Effect"),
			[
				neverType,
				neverType,
				{ kind: "TS_PARENTHESIZED_TYPE", ty: serviceType },
			],
			interfaceParent,
		),
		true,
	],
	[
		"Effect.Effect with never requirement",
		refType(
			qualifiedName("Effect", "Effect"),
			[neverType, neverType, neverType],
			interfaceParent,
		),
		false,
	],
	[
		"Effect.Effect with parenthesized never requirement",
		refType(
			qualifiedName("Effect", "Effect"),
			[neverType, neverType, { kind: "TS_PARENTHESIZED_TYPE", ty: neverType }],
			interfaceParent,
		),
		false,
	],
	[
		"Effect.Effect with two type arguments",
		refType(
			qualifiedName("Effect", "Effect"),
			[neverType, neverType],
			interfaceParent,
		),
		false,
	],
	[
		"Effect.Effect with one type argument",
		refType(qualifiedName("Effect", "Effect"), [neverType], interfaceParent),
		false,
	],
	[
		"Effect.Effect without type arguments",
		refType(qualifiedName("Effect", "Effect"), undefined, interfaceParent),
		false,
	],
	[
		"non-Effect qualified type with three arguments",
		refType(
			qualifiedName("Stream", "Stream"),
			[neverType, neverType, serviceType],
			interfaceParent,
		),
		false,
	],
	[
		"non-Effect bare type with three arguments",
		refType(
			refIdentifier("Layer"),
			[neverType, neverType, serviceType],
			interfaceParent,
		),
		false,
	],
	[
		"Effect.Effect outside interface, type alias, or object type",
		refType(
			qualifiedName("Effect", "Effect"),
			[neverType, neverType, serviceType],
			{ kind: "TS_RETURN_TYPE_ANNOTATION", parent: functionDeclParent },
		),
		false,
	],
] as const)(
	"checks noPortEffectRequirements for %s",
	functionalDetailTests,
	(_, node, rejected) => {
		rules.noPortEffectRequirements.run(
			node as unknown as Parameters<
				typeof rules.noPortEffectRequirements.run
			>[0],
			context("apps/asset/src/capabilities/sources/contract.ts"),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(serviceType);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("noPortEffectRequirements:");
			expect(diagnostics[0].message).toContain(
				"biome-ignore lint/plugin/noPortEffectRequirements:",
			);
		}
	},
);

test.each([
	[
		"backend app capability contract.ts",
		"apps/asset/src/capabilities/sources/contract.ts",
		true,
	],
	[
		"backend app capability contract subdirectory file",
		"apps/asset/src/capabilities/sources/contract/failure.ts",
		true,
	],
	[
		"backend app nested contract subdirectory file",
		"apps/asset/src/capabilities/sources/contract/nested/port.ts",
		true,
	],
	[
		"Factory capabilities package contract.ts",
		"/repo/packages/factory-capabilities/src/capabilities/job/contract.ts",
		true,
	],
	[
		"Windows path in backend capability contract",
		"C:\\repo\\apps\\wallpaper\\src\\capabilities\\creation\\contract.ts",
		true,
	],
	[
		"backend capability implementation file",
		"apps/asset/src/capabilities/sources/handler.ts",
		false,
	],
	[
		"backend driven adapter",
		"apps/asset/src/adapters/sources/contract.ts",
		false,
	],
	[
		"Factory driven adapter package",
		"packages/factory-adapter-github/src/capabilities/example/contract.ts",
		false,
	],
	[
		"frontend apps/web workspace",
		"apps/web/src/capabilities/example/contract.ts",
		false,
	],
	[
		"frontend apps/web-e2e workspace",
		"apps/web-e2e/src/capabilities/example/contract.ts",
		false,
	],
	[
		"colocated contract test file",
		"apps/asset/src/capabilities/sources/contract/example.test.ts",
		false,
	],
	[
		"shared library package",
		"packages/connections/src/capabilities/example/contract.ts",
		false,
	],
] as const)(
	"scopes noPortEffectRequirements to backend capability contracts: %s",
	functionalDetailTests,
	(_, filePath, rejected) => {
		const node = refType(
			qualifiedName("Effect", "Effect"),
			[neverType, neverType, serviceType],
			interfaceParent,
		);
		rules.noPortEffectRequirements.run(
			node as unknown as Parameters<
				typeof rules.noPortEffectRequirements.run
			>[0],
			context(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
	},
);

const repoProbe = [
	"export interface ProbePort {",
	"  readonly run: () => Effect.Effect<void, never, ProbeService>;",
	"}",
	"",
].join("\n");

const repoScopeCases = [
	["apps/asset/src/capabilities/example/contract.ts", true],
	["apps/asset/src/capabilities/example/contract/ports.ts", true],
	["packages/factory-capabilities/src/capabilities/job/contract.ts", true],
	[
		"packages/factory-capabilities/src/capabilities/plan/contract/actions.ts",
		true,
	],
	["apps/asset/src/capabilities/example/handler.ts", false],
	["apps/asset/src/adapters/example/contract.ts", false],
	[
		"packages/factory-adapter-github/src/capabilities/example/contract.ts",
		false,
	],
	["apps/web/src/capabilities/example/contract.ts", false],
	["apps/web-e2e/src/capabilities/example/contract.ts", false],
	["packages/connections/src/capabilities/example/contract.ts", false],
	["apps/asset/src/capabilities/example/contract/ports.test.ts", false],
] as const;

test(
	"enforces noPortEffectRequirements only in backend capability contracts via repository biome configs",
	commandTests,
	() => {
		const result = lintRepository(
			Object.fromEntries(repoScopeCases.map(([path]) => [path, repoProbe])),
		);
		expect(result.checked).toBe(repoScopeCases.length);
		for (const [path, enforced] of repoScopeCases) {
			const matches = (result.diagnostics.get(path) ?? []).filter(
				(d) =>
					d.category === "plugin" &&
					d.message.startsWith("noPortEffectRequirements:"),
			);
			expect(matches, path).toHaveLength(Number(enforced));
			if (enforced) {
				expect(matches[0].location?.start).toEqual({ line: 2, column: 50 });
			}
		}
	},
);
