import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const ruleDiagnostics = (sources: readonly string[], rule: string) =>
	lint(sources).map((diagnostics) =>
		diagnostics.filter((d) => d.message.startsWith(`${rule}:`)),
	);

test(
	"assertions in parameter and destructuring defaults are visited",
	functionalDetailTests,
	() => {
		const declarations = [
			"function check(value = expect(1)) {} check();",
			"const { value = expect(1) } = {};",
			"const { value: renamed = expect(1) } = {};",
		];
		const sources = declarations.flatMap((declaration) => {
			const source = `import { expect } from 'vitest'; ${declaration}`;
			return [source, source.replace("expect(1)", "expect(1).toBe(1)")];
		});
		const results = ruleDiagnostics(sources, "valid-expect");
		for (const [index, declaration] of declarations.entries()) {
			expect(results[index * 2].length, declaration).toBe(1);
			expect(results[index * 2 + 1], declaration).toStrictEqual([]);
		}
	},
);

test(
	"poll assertions in defaults retain upstream await validation",
	functionalDetailTests,
	() => {
		const [invalid, valid] = ruleDiagnostics(
			[
				"import { expect } from 'vitest'; const check = (value = expect.poll(() => 1).toBe(1)) => {}; check();",
				"const check = (value = application.poll(() => 1).toBe(1)) => {}; check();",
			],
			"require-awaited-expect-poll",
		);
		expect(invalid.length).toBe(1);
		expect(valid).toStrictEqual([]);
	},
);
