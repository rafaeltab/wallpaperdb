import { beforeEach, expect, test } from "vitest";
import { diagnostics, loadRules } from "./biome-boundary.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const rules = await loadRules();

beforeEach(() => {
	diagnostics.length = 0;
});

const identifier = (valueToken: string) => ({
	kind: "JS_IDENTIFIER_EXPRESSION",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken },
});

const stringLiteral = (value: string) => ({
	kind: "JS_STRING_LITERAL_EXPRESSION",
	valueToken: JSON.stringify(value),
});

function problemObject(
	members: readonly object[],
	parent?: object,
): Record<string, unknown> {
	return {
		kind: "JS_OBJECT_EXPRESSION",
		members,
		parent,
	};
}

function problemProp(key: string, value: object) {
	return {
		kind: "JS_PROPERTY_OBJECT_MEMBER",
		name: { kind: "JS_LITERAL_MEMBER_NAME", value: key },
		value,
	};
}

function constBinding(initializer: object) {
	const declaration: Record<string, unknown> = {
		kind: "JS_VARIABLE_DECLARATION",
		kindToken: "const",
	};
	const list: Record<string, unknown> = {
		kind: "JS_VARIABLE_DECLARATOR_LIST",
		parent: declaration,
	};
	const declarator: Record<string, unknown> = {
		kind: "JS_VARIABLE_DECLARATOR",
		initializer: { expression: initializer },
		parent: list,
	};
	return { kind: "JS_IDENTIFIER_BINDING", parent: declarator };
}

function semanticContext(
	filePath: string,
	bindings: ReadonlyMap<object, object> = new Map(),
) {
	return {
		filePath,
		model: {
			binding(reference: object) {
				const syntax = bindings.get(reference);
				return syntax ? { syntax: () => syntax } : undefined;
			},
		},
	} as unknown as Parameters<typeof rules.requireProblemDetailsTypeUri.run>[1];
}

test.each([
	[
		"valid static WallpaperDB problem URI",
		problemObject([
			problemProp(
				"type",
				stringLiteral(
					"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/generic-server.md",
				),
			),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Internal server error")),
		]),
		"apps/asset/src/http/problem.ts",
		false,
	],
	[
		"valid dynamic template WallpaperDB problem URI",
		problemObject([
			problemProp("type", {
				kind: "JS_TEMPLATE_EXPRESSION",
				elements: [
					{
						kind: "JS_TEMPLATE_CHUNK_ELEMENT",
						templateChunkToken:
							"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/factory-v2-",
					},
					{ kind: "JS_TEMPLATE_ELEMENT", expression: identifier("code") },
					{ kind: "JS_TEMPLATE_CHUNK_ELEMENT", templateChunkToken: ".md" },
				],
			}),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Rejected")),
		]),
		"apps/factory/src/http/v2/translation.ts",
		false,
	],
	[
		"non-WallpaperDB URI in Problem Details object",
		problemObject([
			problemProp("type", stringLiteral("https://example.com/problems/bad")),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Bad")),
		]),
		"apps/asset/src/http/problem.ts",
		true,
	],
	[
		"uppercase slug in WallpaperDB problem URI",
		problemObject([
			problemProp(
				"type",
				stringLiteral(
					"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/NotFound.md",
				),
			),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("detail", stringLiteral("Missing")),
		]),
		"apps/asset/src/http/problem.ts",
		true,
	],
	[
		"nested path slash in WallpaperDB problem URI",
		problemObject([
			problemProp(
				"type",
				stringLiteral(
					"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/sub/not-found.md",
				),
			),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Not found")),
		]),
		"apps/asset/src/http/problem.ts",
		true,
	],
	[
		"template URI missing .md suffix",
		problemObject([
			problemProp("type", {
				kind: "JS_TEMPLATE_EXPRESSION",
				elements: [
					{
						kind: "JS_TEMPLATE_CHUNK_ELEMENT",
						templateChunkToken:
							"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/",
					},
					{ kind: "JS_TEMPLATE_ELEMENT", expression: identifier("slug") },
				],
			}),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Error")),
		]),
		"apps/asset/src/http/problem.ts",
		true,
	],
	[
		"string concatenation with wrong prefix",
		problemObject([
			problemProp("type", {
				kind: "JS_BINARY_EXPRESSION",
				operatorToken: "+",
				left: stringLiteral("https://example.com/problems/"),
				right: identifier("slug"),
			}),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Error")),
		]),
		"apps/asset/src/http/problem.ts",
		true,
	],
	[
		"about:blank is not double-reported by requireProblemDetailsTypeUri",
		problemObject([
			problemProp("type", stringLiteral("about:blank")),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Error")),
		]),
		"apps/asset/src/http/problem.ts",
		false,
	],
	[
		"bare slug in non-strict lookup table object is allowed",
		problemObject([
			problemProp("type", stringLiteral("not-found")),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Not found")),
		]),
		"apps/asset/src/http/analysis-inputs.ts",
		false,
	],
	[
		"unrelated object without status is allowed",
		problemObject([
			problemProp("type", stringLiteral("https://example.com/event")),
			problemProp("title", stringLiteral("Created")),
		]),
		"apps/asset/src/http/events.ts",
		false,
	],
	[
		"excluded frontend workspace is skipped",
		problemObject([
			problemProp("type", stringLiteral("https://example.com/problems/bad")),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Bad")),
		]),
		"apps/web/src/features/problem.ts",
		false,
	],
] as const)(
	"checks requireProblemDetailsTypeUri for %s",
	functionalDetailTests,
	(_, node, filePath, rejected) => {
		rules.requireProblemDetailsTypeUri.run(
			node as unknown as Parameters<
				typeof rules.requireProblemDetailsTypeUri.run
			>[0],
			semanticContext(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain(
				"requireProblemDetailsTypeUri:",
			);
		}
	},
);

test(
	"checks requireProblemDetailsTypeUri resolves const problemBase in template literals",
	functionalDetailTests,
	() => {
		const baseRef = {
			kind: "JS_REFERENCE_IDENTIFIER",
			valueToken: "problemBase",
		};
		const baseIdent = { kind: "JS_IDENTIFIER_EXPRESSION", name: baseRef };
		const node = problemObject([
			problemProp("type", {
				kind: "JS_TEMPLATE_EXPRESSION",
				elements: [
					{ kind: "JS_TEMPLATE_ELEMENT", expression: baseIdent },
					{ kind: "JS_TEMPLATE_ELEMENT", expression: identifier("name") },
					{ kind: "JS_TEMPLATE_CHUNK_ELEMENT", templateChunkToken: ".md" },
				],
			}),
			problemProp("status", { kind: "JS_NUMBER_LITERAL_EXPRESSION" }),
			problemProp("title", stringLiteral("Error")),
		]);
		const bindings = new Map<object, object>([
			[
				baseRef,
				constBinding(
					stringLiteral(
						"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/",
					),
				),
			],
		]);
		rules.requireProblemDetailsTypeUri.run(
			node as unknown as Parameters<
				typeof rules.requireProblemDetailsTypeUri.run
			>[0],
			semanticContext("apps/asset/src/http/inspection.ts", bindings),
		);
		expect(diagnostics).toHaveLength(0);
	},
);
