import { beforeAll, describe, expect, test } from "vitest";
import { type Diagnostic, lint, type LintCase } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const warning = "noMixedAwaitBeforeImplicitElse:";
const splitSuspensionWarning = "noSplitSuspensionInInitializer:";

const mixedAwaitCases = [
	"condition ? cached : await load()",
	"condition ? (await load()) : cached",
] as const;

const splitSuspensionCases = [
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

const finalInitializerCases = [
	["cached", "condition ? cached : await load()", 1],
	["condition ? cached : await load()", "cached", 0],
] as const;

describe("coverage branch Biome warnings", functionalDetailTests, () => {
	const cases: LintCase[] = [
		...mixedAwaitCases.map((value) => ({
			source: `async function run() {
			const result = ${value};
			// A comment does not interrupt the statement sequence.
			if (result) await publish(result);
		}`,
			filename: "src/example.ts",
		})),
		{
			source: `async function run() {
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
			filename: "src/example.ts",
		},
		...splitSuspensionCases.map(([, source]) => ({
			source,
			filename: "src/example.ts",
		})),
		{
			source: `function* run() {
			const shared = yield* (condition ? read() : load());
			const different = condition ? yield* read() : yield load();
			return [shared, different];
		}`,
			filename: "src/example.ts",
		},
		...finalInitializerCases.map(([first, last]) => ({
			source: `async function run() {
			const first = ${first}, last = ${last};
			if (last) publish(last);
		}`,
			filename: "src/example.ts",
		})),
	];

	let results: Diagnostic[][] = [];

	beforeAll(() => {
		results = lint(cases);
	});

	test.each(mixedAwaitCases.map((value, index) => [value, index]))(
		"warns about a mixed-await initializer before an implicit else: %s",
		(_, index) => {
			expect(results[index]).toEqual([
				expect.objectContaining({
					severity: "warning",
					message: expect.stringContaining(warning),
				}),
			]);
		},
	);

	const nearbyIndex = mixedAwaitCases.length;
	test("allows nearby patterns outside the coverage warning", () => {
		expect(results[nearbyIndex]).toEqual([]);
	});

	const splitOffset = nearbyIndex + 1;
	test.each(
		splitSuspensionCases.map(([name], index) => [name, splitOffset + index]),
	)("warns about %s in a ternary initializer", (_, index) => {
		expect(results[index]).toEqual([
			expect.objectContaining({
				severity: "warning",
				message: expect.stringContaining(splitSuspensionWarning),
			}),
		]);
	});

	const sharedYieldIndex = splitOffset + splitSuspensionCases.length;
	test("allows one shared yield* and different suspension forms", () => {
		expect(results[sharedYieldIndex]).toEqual([]);
	});

	const finalOffset = sharedYieldIndex + 1;
	test.each(
		finalInitializerCases.map(([first, last, expected], index) => [
			first,
			last,
			expected,
			finalOffset + index,
		]),
	)(
		"uses only the final initializer before the guard (%s, %s)",
		(_, __, expected, index) => {
			const diagnostics = results[index];
			expect(diagnostics).toHaveLength(expected);
			if (expected > 0) expect(diagnostics[0].message).toContain(warning);
		},
	);
});
