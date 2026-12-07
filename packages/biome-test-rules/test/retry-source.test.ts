import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const retries = (source: string) =>
	lint(source).filter((d) => d.message.startsWith("test-policy/no-retries:"));

test(
	"the pinned retry rule covers registrations, import aliases and shared spreads",
	functionalDetailTests,
	() => {
		const diagnostics = retries(`
import { expect, it, test as scenario, describe } from 'vitest';
import * as checks from 'vitest';
const check = () => expect(1).toBe(1);
it('inline', { retry: 3 }, check);
scenario('alias', { retry: 1 }, check);
checks.test('namespace', { retry: 2 }, check);
describe('suite', { retry: 2 }, () => it('nested', check));
const options = { retry: 4 };
it.each([1])('shared options', { ...options }, check);
`);
		expect(diagnostics.length, JSON.stringify(diagnostics)).toBe(5);
	},
);

test(
	"the pinned retry rule follows initializer aliases and terminates cycles",
	functionalDetailTests,
	() => {
		for (const alias of [
			"const scenario = it;",
			"const first = it; const scenario = first;",
			"const scenario = it.each([1]);",
			"const scenario = checks.test;",
			"const group = checks; const scenario = group.it;",
		])
			expect(
				retries(
					`import { it } from 'vitest'; import * as checks from 'vitest'; ${alias} scenario('case', { retry: 3 }, () => {});`,
				).length,
				alias,
			).toBe(1);
		for (const source of [
			"const request = () => {}; const scenario = request; scenario('request', { retry: 3 }, () => {});",
			"const first = second; const second = first; first('cycle', { retry: 3 }, () => {});",
			"import { it } from 'vitest'; const options = { retry: 3 }; it.each([{ retry: 2 }])('data', value => value.retry); it('application', () => options);",
		])
			expect(retries(source), source).toStrictEqual([]);
	},
);

test(
	"retry translation retains initializer-only syntax instead of adding flow analysis",
	functionalDetailTests,
	() => {
		for (const source of [
			"import { it } from 'vitest'; let options; options = { retry: 3 }; it('case', options, () => {});",
			"import { it } from 'vitest'; it('case', flag ? { retry: 3 } : {}, () => {});",
			"import { it } from 'vitest'; const key = 'retry'; it('case', { [key]: 3 }, () => {});",
		])
			expect(retries(source), source).toStrictEqual([]);
	},
);

test(
	"identically spelled options resolve independently in sibling scopes",
	functionalDetailTests,
	() => {
		const diagnostics = retries(`
import { it } from 'vitest';
{
  const options = { retry: 3 };
  it('first', options, () => {});
}
{
  const options = { retry: 3 };
  it('second', options, () => {});
}
`);
		expect(diagnostics).toHaveLength(2);
	},
);
