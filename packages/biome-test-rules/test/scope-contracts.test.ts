import type { Scope } from "@biomejs/runtime/plugin";
import { expect, test } from "vitest";
import { resolveScope } from "../src/scope.ts";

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

test("an empty inner scope resolves the aliased import from its parent", () => {
	expect(
		resolveScope(scope(undefined, scope(imported)), "check"),
	).toStrictEqual({
		source: "vitest",
		imported: "expect",
		local: "check",
	});
});

test("a local binding shadows an imported assertion with the same name", () => {
	const local = {
		parent: { kind: "JS_VARIABLE_DECLARATOR" },
		ancestors: () => [],
	};
	expect(resolveScope(scope(local, scope(imported)), "check")).toBe("local");
});
