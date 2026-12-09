import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

test(
	"Biome rejects unhandled directly imported helper promises",
	functionalDetailTests,
	() => {
		const files = {
			"helper.ts":
				"export function load(): Promise<string> { return Promise.resolve('done'); }",
		};
		const [floating, awaited, caught] = lint([
			{ source: "import { load } from './helper'; load();", files },
			{ source: "import { load } from './helper'; await load();", files },
			{
				source: "import { load } from './helper'; load().catch(() => {});",
				files,
			},
		]);
		expect(
			floating.some((d) => d.category.endsWith("noFloatingPromises")),
		).toBeTruthy();
		expect(awaited).toStrictEqual([]);
		expect(caught).toStrictEqual([]);
	},
);
