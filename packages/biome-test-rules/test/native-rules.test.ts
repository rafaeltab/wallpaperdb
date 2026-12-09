import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

test(
	"native restricted properties cover the four configured TODO names and message",
	functionalDetailTests,
	() => {
		const objects = ["it", "test", "describe", "suite"];
		const results = lint([
			...objects.map((object) => `${object}.todo('unfinished');`),
			"application.todo('request');",
		]);
		for (const [index, object] of objects.entries()) {
			expect(
				results[index].some((d) =>
					d.category.endsWith("noJsRestrictedProperties"),
				),
				object,
			).toBeTruthy();
		}
		expect(results[objects.length]).toStrictEqual([]);

		const terminal = lint(
			objects.map((object) => `${object}.todo('unfinished');`).join("\n"),
			{},
			"example.test.ts",
			"terminal",
		);
		const matches = terminal.match(
			/Track unfinished tests in an issue rather than a passing placeholder\./g,
		);
		expect(matches).toHaveLength(objects.length);
	},
);

test(
	"native rules own floating promises, focus, skip and self-comparison",
	functionalDetailTests,
	() => {
		const cases = [
			["async function work() {} work();", "noFloatingPromises"],
			["it.only('case', () => {});", "noFocusedTests"],
			["it.skip('case', () => {});", "noSkippedTests"],
			["const value = 1; value === value;", "noSelfCompare"],
		] as const;
		const results = lint(cases.map(([source]) => source));
		for (const [index, [, rule]] of cases.entries())
			expect(
				results[index].some((d) => d.category.endsWith(rule)),
				rule,
			).toBeTruthy();
	},
);
