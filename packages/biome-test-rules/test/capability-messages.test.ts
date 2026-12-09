import { expect, test } from "vitest";
import { functionalDetailTests } from "./helpers/tags.ts";
import { lint } from "./lint.ts";

const implementation = "apps/user/src/capabilities/profile/implementation.ts";

/** The source text each diagnostic of the rule points at. */
function reported(source: string, filename = implementation) {
	const lines = source.split("\n");
	return lint(source, {}, filename)
		.filter(({ message }) => message.includes("noProseOutsideMessages:"))
		.map((diagnostic) => {
			const { start, end } = diagnostic.location as unknown as {
				start: { line: number; column: number };
				end: { line: number; column: number };
			};
			expect(start.line).toBe(end.line);
			return lines[start.line - 1].slice(start.column - 1, end.column - 1);
		});
}

test(
	"reports user-facing text in capability code",
	functionalDetailTests,
	() => {
		expect(
			reported(
				[
					"const taken = reject('That Handle is already taken');",
					`const long = { _tag: 'Rejected', reason: \`at most \${limit} Unicode characters\` };`,
					"const sizes = [{ id: 'small', label: 'Small preview' }];",
					"const state = ready ? 'Ready to publish' : 'draft';",
				].join("\n"),
			),
		).toEqual([
			"'That Handle is already taken'",
			`\`at most \${limit} Unicode characters\``,
			"'Small preview'",
			"'Ready to publish'",
		]);
	},
);

test(
	"allows the same text in a capability's messages file",
	functionalDetailTests,
	() => {
		expect(
			reported(
				[
					"export const handleTaken = 'That Handle is already taken';",
					`export const tooLong = (limit: number) => \`at most \${limit} Unicode characters\`;`,
				].join("\n"),
				"apps/user/src/capabilities/profile/messages.ts",
			),
		).toEqual([]);
	},
);

test("allows codes, names and single words", functionalDetailTests, () => {
	expect(
		reported(
			[
				"const outcome = { _tag: 'Rejected', reason: 'incompatible-color-measurements' };",
				"const result = upscale ? 'upscale_avoided' : 'no_resize';",
				`const key = \`profile:\${handle}:picture\`;`,
				"const pattern = new RegExp('^[a-f0-9]{64}$');",
				"const word = 'Rejected';",
				`const padded = \` \${handle} \`;`,
			].join("\n"),
		),
	).toEqual([]);
});

test("allows the message of an Error", functionalDetailTests, () => {
	expect(
		reported(
			[
				"const offline = new Error('The store did not answer');",
				`const invalid = new TypeError(\`Expected a Handle, got \${value}\`);`,
				"const failure = new ProfileUnavailable({ operation: 'read', cause: new Error('connection lost') });",
			].join("\n"),
		),
	).toEqual([]);
});

test("allows log messages and log annotations", functionalDetailTests, () => {
	expect(
		reported(
			[
				"const failed = Effect.logError('Initial picture import failed; will retry', { stage: 'first attempt' });",
				"const annotated = Effect.annotateLogs(effect, 'category', 'profile picture retention');",
				"const piped = effect.pipe(Effect.annotateLogs({ category: 'profile picture retention' }));",
			].join("\n"),
		),
	).toEqual([]);
});

test("allows the names mutation testing skips", functionalDetailTests, () => {
	expect(
		reported(
			[
				"const find = Effect.fn('find a profile')(function* () {});",
				"const traced = Effect.withSpan(effect, 'find a profile');",
				"const total = Metric.counter('profiles found', { description: 'Profiles found by Handle' });",
				"const skipped = count('skipped pictures', { reason: 'not_image' });",
				"class Profiles extends Context.Service<Profiles, Api>()('the profile service') {}",
			].join("\n"),
		),
	).toEqual([]);
});

test(
	"reports text in code that a named call only wraps",
	functionalDetailTests,
	() => {
		expect(
			reported(
				[
					"const find = Effect.fn('profiles.find')(function* (handle: string) {",
					"  return 'No Profile has that Handle';",
					"});",
					"const logged = Effect.logInfo(describe('Profile was found'));",
				].join("\n"),
			),
		).toEqual(["'No Profile has that Handle'", "'Profile was found'"]);
	},
);

test.each([
	["an adapter", "apps/user/src/adapters/profiles/index.ts"],
	["a capability test", "apps/user/test/profile-capability.test.ts"],
	["Factory", "apps/factory/src/capabilities/board/implementation.ts"],
])("leaves %s alone", functionalDetailTests, (_name, filename) => {
	expect(
		reported("const taken = reject('That Handle is already taken');", filename),
	).toEqual([]);
});
