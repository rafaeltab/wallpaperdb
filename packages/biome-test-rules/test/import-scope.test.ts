import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const ruleDiagnostics = (sources: readonly string[], rule: string) =>
	lint(sources).map((diagnostics) =>
		diagnostics.filter((d) => d.message.startsWith(`${rule}:`)),
	);

test(
	"the pinned parser recognizes destructured dynamic and require imports",
	functionalDetailTests,
	() => {
		const modules = ["await import('vitest')", "require('vitest')"];
		const results = ruleDiagnostics(
			[
				...modules.map(
					(module) => `const { expect: check } = ${module}; check(1);`,
				),
				"const { expect: check } = require('application'); check(1);",
			],
			"valid-expect",
		);
		for (const [index, module] of modules.entries())
			expect(results[index].length, module).toBe(1);
		expect(results[modules.length]).toStrictEqual([]);
	},
);

test(
	"an unrelated nested function parameter is not a test callback context",
	functionalDetailTests,
	() => {
		const [nested, direct] = ruleDiagnostics(
			[
				"test('case', () => { const helper = (expect) => { expect(1); }; helper(() => {}); });",
				"test('case', (expect) => { expect(1); });",
			],
			"valid-expect",
		);
		expect(nested).toStrictEqual([]);
		expect(direct.length).toBe(1);
	},
);

test(
	"static template import sources retain the pinned raw module value",
	functionalDetailTests,
	() => {
		const loaders = ["require", "await import"];
		const ignoredSources = [
			"`application`",
			`\`vi\${name}\``,
			"`vi\\u0074est`",
		];
		const cases: { label: string; source: string; expectedCount: number }[] =
			[];
		for (const loader of loaders) {
			const declaration = `const { expect: check } = ${loader}(\`vitest\`);`;
			cases.push(
				{ label: loader, source: `${declaration} check(1);`, expectedCount: 1 },
				{
					label: `${loader} valid`,
					source: `${declaration} check(1).toBe(1);`,
					expectedCount: 0,
				},
			);
			for (const source of ignoredSources)
				cases.push({
					label: `${loader} ${source}`,
					source: `const { expect: check } = ${loader}(${source}); check(1);`,
					expectedCount: 0,
				});
		}
		const results = ruleDiagnostics(
			cases.map((entry) => entry.source),
			"valid-expect",
		);
		for (const [index, entry] of cases.entries()) {
			if (entry.expectedCount === 0)
				expect(results[index], entry.label).toStrictEqual([]);
			else expect(results[index].length, entry.label).toBe(entry.expectedCount);
		}
	},
);

test(
	"static template destructuring keys retain upstream imported names",
	functionalDetailTests,
	() => {
		const loaders = ["require('vitest')", "await import('vitest')"];
		const ignoredKeys = ["`application`", `\`ex\${name}\``, "`ex\\u0070ect`"];
		const sources = [
			...loaders.map(
				(loader) => `const { [\`expect\`]: check } = ${loader}; check(1);`,
			),
			...ignoredKeys.map(
				(key) =>
					`const { [${key}]: check } = await import('vitest'); check(1);`,
			),
			"const { [`expect`]: check } = await import('application'); check(1);",
		];
		const results = ruleDiagnostics(sources, "valid-expect");
		for (const [index, loader] of loaders.entries())
			expect(results[index].length, loader).toBe(1);
		for (const [index, key] of ignoredKeys.entries())
			expect(results[loaders.length + index], key).toStrictEqual([]);
		expect(results[loaders.length + ignoredKeys.length]).toStrictEqual([]);
	},
);

test(
	"escaped require identifiers retain the pinned loader identity",
	functionalDetailTests,
	() => {
		const loaders = [String.raw`requ\u0069re`, String.raw`requ\u{69}re`];
		const cases: { label: string; source: string; expectedCount: number }[] =
			[];
		for (const loader of loaders) {
			cases.push(
				{
					label: loader,
					source: `const { expect: check } = ${loader}('vitest'); check(1);`,
					expectedCount: 1,
				},
				{
					label: `${loader} valid`,
					source: `const { expect: check } = ${loader}('vitest'); check(1).toBe(1);`,
					expectedCount: 0,
				},
				{
					label: `${loader} application`,
					source: `const { expect: check } = ${loader}('application'); check(1);`,
					expectedCount: 0,
				},
			);
		}
		const results = ruleDiagnostics(
			cases.map((entry) => entry.source),
			"valid-expect",
		);
		for (const [index, entry] of cases.entries()) {
			if (entry.expectedCount === 0)
				expect(results[index], entry.label).toStrictEqual([]);
			else expect(results[index].length, entry.label).toBe(entry.expectedCount);
		}
	},
);
