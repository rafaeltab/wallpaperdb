import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const fixtures: Record<
	string,
	{
		cases: {
			source: string;
			valid: boolean;
			messages: string[];
			[key: string]: unknown;
		}[];
	}
> = JSON.parse(
	readFileSync(new URL("./upstream-fixtures.json", import.meta.url), "utf8"),
);
test(
	"pinned valid-expect rejects its default async matcher without awaiting",
	functionalDetailTests,
	() => {
		const diagnostics = lint(
			'test("valid-expect", () => { expect(Promise.resolve(2)).toResolve(); });',
		);
		expect(
			diagnostics.some((d) => d.message.startsWith("valid-expect:")),
			JSON.stringify(diagnostics),
		).toBeTruthy();
	},
);

for (const [rule, group] of Object.entries(fixtures))
	test(`configured upstream ${rule} fixtures`, functionalDetailTests, () => {
		const failures = [];
		const batch = lint(group.cases.map((fixture) => fixture.source));
		for (const [index, fixture] of group.cases.entries()) {
			const diagnostics = batch[index].filter((d) =>
				d.message.startsWith(`${rule}:`),
			);
			if (diagnostics.length !== (fixture.valid ? 0 : fixture.messages.length))
				failures.push({ ...fixture, diagnostics });
		}
		expect(failures).toStrictEqual([]);
	});
