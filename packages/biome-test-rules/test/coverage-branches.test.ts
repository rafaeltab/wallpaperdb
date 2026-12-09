import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const warning = "noMixedAwaitBeforeImplicitElse:";
const splitSuspensionWarning = "noSplitSuspensionInInitializer:";

test(
	"warns about a mixed-await initializer before an implicit else",
	functionalDetailTests,
	() => {
		const initializers = [
			"condition ? cached : await load()",
			"condition ? (await load()) : cached",
		];
		const results = lint(
			initializers.map((value) => ({
				source: `async function run() {
			const result = ${value};
			// A comment does not interrupt the statement sequence.
			if (result) await publish(result);
		}`,
				filename: "src/example.ts",
			})),
		);
		for (const [index, value] of initializers.entries()) {
			expect(results[index], value).toEqual([
				expect.objectContaining({
					severity: "warning",
					message: expect.stringContaining(warning),
				}),
			]);
		}
	},
);

test(
	"allows nearby patterns outside the coverage warning",
	functionalDetailTests,
	() => {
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
	},
);

test(
	"warns about split await or yield* in a ternary initializer",
	functionalDetailTests,
	() => {
		const cases = [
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
		] as const;
		const results = lint(
			cases.map(([, source]) => ({ source, filename: "src/example.ts" })),
		);
		for (const [index, [name]] of cases.entries()) {
			expect(results[index], name).toEqual([
				expect.objectContaining({
					severity: "warning",
					message: expect.stringContaining(splitSuspensionWarning),
				}),
			]);
		}
	},
);

test(
	"allows one shared yield* and different suspension forms",
	functionalDetailTests,
	() => {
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
	},
);

test(
	"uses only the final initializer before the guard",
	functionalDetailTests,
	() => {
		const cases = [
			["cached", "condition ? cached : await load()", 1],
			["condition ? cached : await load()", "cached", 0],
		] as const;
		const results = lint(
			cases.map(([first, last]) => ({
				source: `async function run() {
			const first = ${first}, last = ${last};
			if (last) publish(last);
		}`,
				filename: "src/example.ts",
			})),
		);
		for (const [index, [first, last, expected]] of cases.entries()) {
			const diagnostics = results[index];
			expect(diagnostics, `${first}, ${last}`).toHaveLength(expected);
			if (expected > 0) expect(diagnostics[0].message).toContain(warning);
		}
	},
);
