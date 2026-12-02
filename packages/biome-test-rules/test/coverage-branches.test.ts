import { expect, test } from "vitest";
import { lint } from "./lint.ts";

const warning = "noMixedAwaitBeforeImplicitElse:";
const splitSuspensionWarning = "noSplitSuspensionInInitializer:";

test.each([
	"condition ? cached : await load()",
	"condition ? (await load()) : cached",
])(
	"warns about a mixed-await initializer before an implicit else: %s",
	(value) => {
		const diagnostics = lint(
			`async function run() {
			const result = ${value};
			// A comment does not interrupt the statement sequence.
			if (result) await publish(result);
		}`,
			{},
			"src/example.ts",
		);
		expect(diagnostics).toEqual([
			expect.objectContaining({
				severity: "warning",
				message: expect.stringContaining(warning),
			}),
		]);
	},
);

test("allows nearby patterns outside the coverage warning", () => {
	const diagnostics = lint(
		`async function run() {
			const first = condition ? cached : await load();
			if (first) publish(first); else skip();
			const second = await (condition ? read() : load());
			if (second) publish(second);
			const third = condition ? cached : fallback;
			if (third) publish(third);
			const fourth = condition ? cached : await load();
			record(fourth);
			if (fourth) publish(fourth);
		}`,
		{},
		"src/example.ts",
	);
	expect(diagnostics).toEqual([]);
});

test.each([
	[
		"await in both arms",
		`async function run() {
			const result = condition ? (await read()) : await load();
			const publishResult = () => publish(result);
			if (result) publishResult(); else skip();
		}`,
	],
	[
		"yield* in both arms",
		`function* run() {
			const result = (condition ? yield* read() : (yield* load()));
			if (result) publish(result);
		}`,
	],
])("warns about %s in a ternary initializer", (_, source) => {
	expect(lint(source, {}, "src/example.ts")).toEqual([
		expect.objectContaining({
			severity: "warning",
			message: expect.stringContaining(splitSuspensionWarning),
		}),
	]);
});

test("allows one shared yield* and different suspension forms", () => {
	const diagnostics = lint(
		`function* run() {
			const shared = yield* (condition ? read() : load());
			const different = condition ? yield* read() : yield load();
			return [shared, different];
		}`,
		{},
		"src/example.ts",
	);
	expect(diagnostics).toEqual([]);
});

test.each([
	["cached", "condition ? cached : await load()", 1],
	["condition ? cached : await load()", "cached", 0],
])(
	"uses only the final initializer before the guard (%s, %s)",
	(first, last, expected) => {
		const diagnostics = lint(
			`async function run() {
			const first = ${first}, last = ${last};
			if (last) publish(last);
		}`,
			{},
			"src/example.ts",
		);
		expect(diagnostics).toHaveLength(expected);
		if (expected > 0) expect(diagnostics[0].message).toContain(warning);
	},
);
