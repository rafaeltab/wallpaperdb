import { Instrumenter } from "@stryker-mutator/instrumenter";
import { expect, test } from "vitest";
import { nameIgnorer } from "../src/name-ignorer.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const silent = () => undefined;
const logger = {
	isTraceEnabled: () => false,
	isDebugEnabled: () => false,
	isInfoEnabled: () => false,
	isWarnEnabled: () => false,
	isErrorEnabled: () => false,
	isFatalEnabled: () => false,
	trace: silent,
	debug: silent,
	info: silent,
	warn: silent,
	error: silent,
	fatal: silent,
};

/** The source text of each mutant Stryker still evaluates, and of each it skips. */
async function mutants(source: string) {
	const { mutants } = await new Instrumenter(logger).instrument(
		[{ name: "src/capabilities/example.ts", content: source, mutate: true }],
		{ plugins: null, excludedMutations: [], ignorers: [nameIgnorer] },
	);
	const lines = source.split("\n");
	const text = ({ start, end }: (typeof mutants)[number]["location"]) =>
		start.line === end.line
			? lines[start.line].slice(start.column, end.column)
			: `${lines[start.line].slice(start.column)}…`;
	return {
		evaluated: mutants
			.filter(({ status }) => status !== "Ignored")
			.map(({ location }) => text(location)),
		ignored: Object.fromEntries(
			mutants
				.filter(({ status }) => status === "Ignored")
				.map(({ location, statusReason }) => [text(location), statusReason]),
		),
	};
}

test(
	"skips span names and keeps the traced code",
	functionalDetailTests,
	async () => {
		const { evaluated, ignored } = await mutants(
			[
				"const find = Effect.fn('profiles.find')(function* (id: string) {",
				"  return yield* store.find(id).pipe(Effect.withSpan('profiles.store.find'));",
				"});",
				"const traced = Effect.withSpan(find('ada'), 'profiles.find-ada');",
			].join("\n"),
		);

		expect(ignored).toEqual({
			"'profiles.find'": "span name",
			"'profiles.store.find'": "span name",
			"'profiles.find-ada'": "span name",
		});
		expect(evaluated).toEqual(["{…", "'ada'"]);
	},
);

test(
	"skips log message text and keeps the logged values",
	functionalDetailTests,
	async () => {
		const { evaluated, ignored } = await mutants(
			[
				"const report = Effect.logError('Initial picture import failed; will retry', {",
				"  category: 'profile-picture',",
				"});",
				"const summary = Effect.logInfo('Import finished', { imported });",
				"const parts = Effect.log('Import took', elapsed, 'milliseconds');",
			].join("\n"),
		);

		expect(ignored).toEqual({
			"'Initial picture import failed; will retry'": "log message",
			"'Import finished'": "log message",
			"'Import took'": "log message",
			"'milliseconds'": "log message",
		});
		expect(evaluated).toEqual(["{…", "'profile-picture'", "{ imported }"]);
	},
);

test(
	"skips metric names and descriptions and keeps the metric's options",
	functionalDetailTests,
	async () => {
		const { evaluated, ignored } = await mutants(
			[
				"const efficiency = Metric.histogram('asset.variant_selection.efficiency_percent', {",
				"  description: 'Share of requested pixels the selected variant delivers',",
				"  boundaries: [0, 25, 50, 75, 90, 100],",
				"  attributes: { result: 'hit' },",
				"});",
				`const total = Metric.counter(\`variant_generator.\${name}\`, { incremental: true });`,
			].join("\n"),
		);

		expect(ignored).toEqual({
			"'asset.variant_selection.efficiency_percent'": "metric name",
			"'Share of requested pixels the selected variant delivers'":
				"metric description",
			[`\`variant_generator.\${name}\``]: "metric name",
		});
		expect(evaluated).toEqual([
			"{…",
			"[0, 25, 50, 75, 90, 100]",
			"{ result: 'hit' }",
			"'hit'",
			"{ incremental: true }",
			"true",
		]);
	},
);

test(
	"skips the metric name passed to a count helper and keeps its attributes",
	functionalDetailTests,
	async () => {
		const { evaluated, ignored } = await mutants(
			"const skipped = count('skipped', { reason: 'not_image' });",
		);

		expect(ignored).toEqual({ "'skipped'": "metric name" });
		expect(evaluated).toEqual(["{ reason: 'not_image' }", "'not_image'"]);
	},
);

test(
	"skips service keys in both ways of declaring a service",
	functionalDetailTests,
	async () => {
		const { evaluated, ignored } = await mutants(
			[
				"export const Catalog = Context.Service<Catalog>('wallpaperdb.asset.delivery.Catalog');",
				"export class Profiles extends Context.Service<Profiles, Api>()('wallpaperdb.user.profile.Profiles') {}",
			].join("\n"),
		);

		expect(ignored).toEqual({
			"'wallpaperdb.asset.delivery.Catalog'": "service key",
			"'wallpaperdb.user.profile.Profiles'": "service key",
		});
		expect(evaluated).toEqual([]);
	},
);

test(
	"keeps a template that decides what it says",
	functionalDetailTests,
	async () => {
		const { evaluated, ignored } = await mutants(
			`const summary = Effect.logInfo(\`Imported \${total}: \${count > 0 ? 'some' : 'none'}\`);`,
		);

		expect(ignored).toEqual({});
		expect(evaluated).toEqual(
			expect.arrayContaining(["count > 0", "'some'", "'none'"]),
		);
	},
);

test(
	"keeps the arguments of a call on what a named call returns",
	functionalDetailTests,
	async () => {
		const { evaluated, ignored } = await mutants(
			[
				"const found = Effect.fn('profiles.find')(function* (handle: string) {})('ada');",
				"const failed = Effect.logWithLevel('Error')(cause);",
			].join("\n"),
		);

		expect(ignored).toEqual({ "'profiles.find'": "span name" });
		expect(evaluated).toEqual(expect.arrayContaining(["'ada'", "'Error'"]));
	},
);

test(
	"keeps domain codes and other strings that only resemble names",
	functionalDetailTests,
	async () => {
		const { evaluated, ignored } = await mutants(
			[
				"class ProfileUnavailable extends Schema.TaggedErrorClass<ProfileUnavailable>()('ProfileUnavailable', {",
				"  operation: Schema.String,",
				"}) {}",
				"const failure = new ProfileUnavailable({ operation: 'profiles.find' });",
				"const annotated = Effect.annotateLogs(effect, 'category', 'retention');",
				"const described = describe({ description: 'not a metric' });",
				"const updated = Metric.update(total, 'value');",
				"const outcome = outcomes.pipe(Metric.update('timeout'));",
				"const tagged = Metric.update(total, { description: 'an input' });",
				"const keyed = Metric.counter(name, { [description]: 'a computed key' });",
				"const computed = Effect[withSpan](effect, 'a computed callee');",
			].join("\n"),
		);

		expect(ignored).toEqual({});
		expect(evaluated).toEqual(
			expect.arrayContaining([
				"'ProfileUnavailable'",
				"'profiles.find'",
				"'category'",
				"'retention'",
				"'not a metric'",
				"'value'",
				"'timeout'",
				"'an input'",
				"'a computed key'",
				"'a computed callee'",
			]),
		);
	},
);

test(
	"passes over a visited value that is not a Babel path",
	functionalDetailTests,
	() => {
		expect(nameIgnorer.shouldIgnore({})).toBeUndefined();
	},
);
