import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const pluginDiagnostics = (sources: readonly string[]) =>
	lint(sources).map((diagnostics) =>
		diagnostics.filter((d) => d.category === "plugin"),
	);

test(
	"interpolated template members retain empty boundary quasis",
	functionalDetailTests,
	() => {
		const validExpressions = [
			`expect[\`poll\${name}\`](() => 1).toBe(1)`,
			`expect[\`\${name}poll\`](() => 1).toBe(1)`,
			`expect(1)[\`\${name}toBe\`](1)`,
		];
		const invalidExpressions = [
			`expect(1)[\`\${name}not\`]`,
			`expect(1)[\`not\${name}\`]`,
		];
		const results = pluginDiagnostics(
			[...validExpressions, ...invalidExpressions].map(
				(expression) => `import { expect } from 'vitest'; ${expression};`,
			),
		);
		for (const [index, expression] of validExpressions.entries())
			expect(results[index], expression).toStrictEqual([]);
		for (const [index, expression] of invalidExpressions.entries())
			expect(
				results[validExpressions.length + index].filter((d) =>
					d.message.startsWith("valid-expect:"),
				).length,
				expression,
			).toBe(1);
	},
);

test(
	"static template accessors and interpolation expressions remain checked",
	functionalDetailTests,
	() => {
		const [pollInvalid, pollValid, interpolated] = pluginDiagnostics([
			"import { expect } from 'vitest'; expect[`poll`](() => 1).toBe(1);",
			"import { expect } from 'vitest'; await expect[`poll`](() => 1).toBe(1);",
			`import { expect } from 'vitest'; expect(\`value \${expect(1)}\`).toBe('value');`,
		]);
		expect(
			pollInvalid.filter((d) =>
				d.message.startsWith("require-awaited-expect-poll:"),
			).length,
		).toBe(1);
		expect(pollValid).toStrictEqual([]);
		expect(
			interpolated.filter((d) => d.message.startsWith("valid-expect:")).length,
		).toBe(1);
	},
);
