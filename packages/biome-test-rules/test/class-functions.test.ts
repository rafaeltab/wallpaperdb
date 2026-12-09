import { expect, test } from "vitest";
import { lint } from "./lint.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const promiseDiagnostics = (sources: readonly string[]) =>
	lint(sources).map((diagnostics) =>
		diagnostics.filter((d) => d.message.startsWith("valid-expect-in-promise:")),
	);

test(
	"class constructors and methods retain pinned function boundaries",
	functionalDetailTests,
	() => {
		const members = ["constructor", "start"];
		const results = promiseDiagnostics([
			...members.map(
				(member) => `
import { it, expect } from 'vitest';
it('case', async () => {
  class Job {
    ${member}() {
      this.pending = Promise.resolve(1).then(value => expect(value).toBe(1));
    }
  }
  const job = new Job();
  ${member === "start" ? "job.start();" : ""}
  await job.pending;
});`,
			),
			`
import { it, expect } from 'vitest';
it('case', async () => {
  const job = { start() {
    this.pending = Promise.resolve(1).then(value => expect(value).toBe(1));
  } };
  job.start();
  await job.pending;
});`,
		]);
		for (const [index, member] of members.entries())
			expect(results[index], member).toStrictEqual([]);
		expect(results[members.length]).toStrictEqual([]);
	},
);

test(
	"an unhandled promise directly inside a test still reports",
	functionalDetailTests,
	() => {
		const [result] = promiseDiagnostics([
			"import { it, expect } from 'vitest'; it('case', () => { Promise.resolve(1).then(value => expect(value).toBe(1)); });",
		]);
		expect(result.length).toBe(1);
	},
);

test(
	"class accessors retain the same pinned function boundaries",
	functionalDetailTests,
	() => {
		const members = [
			"get pending() { return this.work = Promise.resolve(1).then(value => expect(value).toBe(1)); }",
			"get pending() { this.work = Promise.resolve(1).then(value => expect(value).toBe(1)); return this.work; }",
			"set start(value) { this.work = Promise.resolve(1).then(value => expect(value).toBe(1)); }",
		];
		const results = promiseDiagnostics(
			members.map(
				(member) => `
import { it, expect } from 'vitest';
it('case', async () => {
  class Job { ${member} }
  const job = new Job();
  await job.pending;
  job.start = true;
  await job.work;
});`,
			),
		);
		for (const [index, member] of members.entries())
			expect(results[index], member).toStrictEqual([]);
	},
);

test(
	"class accessor decorators retain assertions outside the function boundary",
	functionalDetailTests,
	() => {
		const members = ["get value() { return 1; }", "set value(value) {}"];
		const sources = members.flatMap((member) => {
			const source = (assertion: string) =>
				`import { expect } from 'vitest'; class Example { @decorate(${assertion}) ${member} }`;
			return [
				source("expect(1)"),
				source("expect(1).toBe(1)"),
				`function expect(value) { return value; } class Example { @decorate(expect(1)) ${member} }`,
			];
		});
		const results = lint(sources);
		for (const [index, member] of members.entries()) {
			const offset = index * 3;
			expect(
				results[offset].filter((d) => d.message.startsWith("valid-expect:"))
					.length,
				member,
			).toBe(1);
			expect(results[offset + 1], member).toStrictEqual([]);
			expect(results[offset + 2], member).toStrictEqual([]);
		}
	},
);
