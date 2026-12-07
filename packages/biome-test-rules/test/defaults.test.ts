import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const diagnostics = (source: string, rule: string) =>
	lint(source).filter((d) => d.message.startsWith(`${rule}:`));

test(
	"assertions in parameter and destructuring defaults are visited",
	functionalDetailTests,
	() => {
		for (const declaration of [
			"function check(value = expect(1)) {} check();",
			"const { value = expect(1) } = {};",
			"const { value: renamed = expect(1) } = {};",
		]) {
			const source = `import { expect } from 'vitest'; ${declaration}`;
			expect(diagnostics(source, "valid-expect").length, declaration).toBe(1);
			expect(
				diagnostics(
					source.replace("expect(1)", "expect(1).toBe(1)"),
					"valid-expect",
				),
			).toStrictEqual([]);
		}
	},
);

test(
	"poll assertions in defaults retain upstream await validation",
	functionalDetailTests,
	() => {
		expect(
			diagnostics(
				"import { expect } from 'vitest'; const check = (value = expect.poll(() => 1).toBe(1)) => {}; check();",
				"require-awaited-expect-poll",
			).length,
		).toBe(1);
		expect(
			diagnostics(
				"const check = (value = application.poll(() => 1).toBe(1)) => {}; check();",
				"require-awaited-expect-poll",
			),
		).toStrictEqual([]);
	},
);
