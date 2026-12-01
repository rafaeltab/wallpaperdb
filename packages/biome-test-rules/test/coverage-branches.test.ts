import { expect, test } from "vitest";
import { lint } from "./lint.ts";

const warning = "noMixedAwaitBeforeImplicitElse:";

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
			const second = condition ? await read() : await load();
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
