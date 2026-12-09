import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const retries = (sources: readonly string[]) =>
	lint(sources).map((diagnostics) =>
		diagnostics.filter((d) => d.message.startsWith("test-policy/no-retries:")),
	);

test(
	"the pinned retry rule covers registrations, import aliases and shared spreads",
	functionalDetailTests,
	() => {
		const [diagnostics] = retries([
			`
import { expect, it, test as scenario, describe } from 'vitest';
import * as checks from 'vitest';
const check = () => expect(1).toBe(1);
it('inline', { retry: 3 }, check);
scenario('alias', { retry: 1 }, check);
checks.test('namespace', { retry: 2 }, check);
describe('suite', { retry: 2 }, () => it('nested', check));
const options = { retry: 4 };
it.each([1])('shared options', { ...options }, check);
`,
		]);
		expect(diagnostics.length, JSON.stringify(diagnostics)).toBe(5);
	},
);

test(
	"the pinned retry rule follows initializer aliases and terminates cycles",
	functionalDetailTests,
	() => {
		const aliases = [
			"const scenario = it;",
			"const first = it; const scenario = first;",
			"const scenario = it.each([1]);",
			"const scenario = checks.test;",
			"const group = checks; const scenario = group.it;",
		];
		const validSources = [
			"const request = () => {}; const scenario = request; scenario('request', { retry: 3 }, () => {});",
			"const first = second; const second = first; first('cycle', { retry: 3 }, () => {});",
			"import { it } from 'vitest'; const options = { retry: 3 }; it.each([{ retry: 2 }])('data', value => value.retry); it('application', () => options);",
		];
		const results = retries([
			...aliases.map(
				(alias) =>
					`import { it } from 'vitest'; import * as checks from 'vitest'; ${alias} scenario('case', { retry: 3 }, () => {});`,
			),
			...validSources,
		]);
		for (const [index, alias] of aliases.entries())
			expect(results[index].length, alias).toBe(1);
		for (const [index, source] of validSources.entries())
			expect(results[aliases.length + index], source).toStrictEqual([]);
	},
);

test(
	"retry translation retains initializer-only syntax instead of adding flow analysis",
	functionalDetailTests,
	() => {
		const sources = [
			"import { it } from 'vitest'; let options; options = { retry: 3 }; it('case', options, () => {});",
			"import { it } from 'vitest'; it('case', flag ? { retry: 3 } : {}, () => {});",
			"import { it } from 'vitest'; const key = 'retry'; it('case', { [key]: 3 }, () => {});",
		];
		const results = retries(sources);
		for (const [index, source] of sources.entries())
			expect(results[index], source).toStrictEqual([]);
	},
);

test(
	"identically spelled options resolve independently in sibling scopes",
	functionalDetailTests,
	() => {
		const [diagnostics] = retries([
			`
import { it } from 'vitest';
{
  const options = { retry: 3 };
  it('first', options, () => {});
}
{
  const options = { retry: 3 };
  it('second', options, () => {});
}
`,
		]);
		expect(diagnostics).toHaveLength(2);
	},
);
