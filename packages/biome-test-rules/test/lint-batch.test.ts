import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

test(
	"reports every isolated lint input beyond the default diagnostic limit",
	functionalDetailTests,
	() => {
		const diagnostics = lint([
			'test("valid", () => { expect(1).toBe(1); });',
			...Array.from(
				{ length: 24 },
				(_, index) => `test("missing-${index}", () => { expect(1); });`,
			),
		]);
		expect(diagnostics).toHaveLength(25);
		expect(diagnostics[0]).toStrictEqual([]);
		for (const result of diagnostics.slice(1))
			expect(
				result.filter((d) => d.message.startsWith("valid-expect:")),
			).toHaveLength(1);
	},
);

test(
	"isolates per-case filenames and helper files within a single batch",
	functionalDetailTests,
	() => {
		const helper =
			"export function load(): Promise<string> { return Promise.resolve('done'); }";
		const diagnostics = lint([
			{
				source: "import { load } from './helper'; load();",
				filename: "example.test.ts",
				files: { "helper.ts": helper },
			},
			{
				source: "export default { test: {} };",
				filename: "apps/api/vitest.config.ts",
			},
		]);
		expect(diagnostics).toHaveLength(2);
		expect(
			diagnostics[0].some((d) => d.category.endsWith("noFloatingPromises")),
		).toBeTruthy();
		expect(
			diagnostics[1].some((d) =>
				d.message.includes("requireNativeVitestConfig:"),
			),
		).toBeTruthy();
	},
);
