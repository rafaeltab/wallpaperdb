import type { RuleContext } from "@biomejs/runtime/plugin";
import { beforeEach, expect, test } from "vitest";
import { diagnostics, loadRules } from "./biome-boundary.ts";
import { functionalDetailTests } from "./helpers/tags.ts";
import { lint } from "./lint.ts";

const implementation = "apps/user/src/capabilities/profile/implementation.ts";

/** The source text each diagnostic of the rule points at. */
function reported(source: string, filename = implementation) {
	const lines = source.split("\n");
	return lint(source, {}, filename)
		.filter(({ message }) => message.includes("noProseOutsideMessages:"))
		.map(({ location }) => {
			const { start, end } = location ?? {};
			if (!start || !end) throw new Error("The diagnostic has no location");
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
					`const found = \`\${count} wallpapers\`;`,
					"const missing = reject('Not a number');",
					"const retry = reject('Unavailable.\\nRetry');",
					"const retryTemplate = reject(`Unavailable.\\nRetry`);",
				].join("\n"),
			),
		).toEqual([
			"'That Handle is already taken'",
			`\`at most \${limit} Unicode characters\``,
			"'Small preview'",
			"'Ready to publish'",
			`\`\${count} wallpapers\``,
			"'Not a number'",
			"'Unavailable.\\nRetry'",
			"`Unavailable.\\nRetry`",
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
				`const searched = \`\${number} \${title}\`;`,
				`const color = \`rgb(\${r}, \${g}, \${b})\`;`,
				`const prefixed = \`id:\${a} \${b}\`;`,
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
				"const either = new Error(missing ? 'The store did not answer' : (reason ?? 'The store refused'));",
				"const detailed = new errors.StoreError('The store failed: ' + detail);",
			].join("\n"),
		),
	).toEqual([]);
});

test(
	"allows log messages and telemetry annotations",
	functionalDetailTests,
	() => {
		expect(
			reported(
				[
					"const failed = Effect.logError('Initial picture import failed; will retry', { stage: 'first attempt' });",
					"const annotated = Effect.annotateLogs(effect, 'category', 'profile picture retention');",
					"const piped = effect.pipe(Effect.annotateLogs({ category: 'profile picture retention' }));",
					"const spanAnnotated = Effect.annotateCurrentSpan('note', 'profile picture retention');",
					"const spanPiped = effect.pipe(Effect.annotateSpans({ note: 'profile picture retention' }));",
				].join("\n"),
			),
		).toEqual([]);
	},
);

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
					"const recounted = recount('pictures were skipped');",
					"const mistaken = errorText('That Handle is already taken');",
					"const mapped = Effect.mapError(effect, 'The store failed again');",
					"const invalid = validationError('Display name is blank');",
				].join("\n"),
			),
		).toEqual([
			"'No Profile has that Handle'",
			"'Profile was found'",
			"'pictures were skipped'",
			"'That Handle is already taken'",
			"'The store failed again'",
			"'Display name is blank'",
		]);
	},
);

test.each([
	["an adapter", "apps/user/src/adapters/profiles/index.ts"],
	["a capability test", "apps/user/test/profile-capability.test.ts"],
])("leaves %s alone", functionalDetailTests, (_name, filename) => {
	expect(
		reported("const taken = reject('That Handle is already taken');", filename),
	).toEqual([]);
});

test(
	"reports text in a service that is not mutation-tested",
	functionalDetailTests,
	() => {
		expect(
			reported(
				"const closed = reject('Closed issue');",
				"apps/factory/src/capabilities/plan/implementation.ts",
			),
		).toEqual(["'Closed issue'"]);
	},
);

// Biome runs plugins in its own process, where coverage cannot see them. These
// cases run the rule in this process on stand-ins for the nodes Biome passes it.
const rules = await loadRules();
type Literal = Parameters<typeof rules.noProseOutsideMessages.run>[0];

beforeEach(() => {
	diagnostics.length = 0;
});

const text = (value?: string) => ({
	kind: "JS_STRING_LITERAL_EXPRESSION",
	valueToken: value === undefined ? undefined : `'${value}'`,
});
const template = (chunks: (string | null)[], tag?: object) => ({
	kind: "JS_TEMPLATE_EXPRESSION",
	tag,
	elements: chunks.map((chunk) =>
		chunk === null
			? { kind: "JS_TEMPLATE_ELEMENT" }
			: { kind: "JS_TEMPLATE_CHUNK_ELEMENT", text: chunk },
	),
});
const named = (name: string) => ({
	kind: "JS_STATIC_MEMBER_EXPRESSION",
	text: name,
});
const call = (callee: object | undefined, kind = "JS_CALL_EXPRESSION") => ({
	kind,
	callee,
});

/** Runs the rule on a literal that sits inside the given parents, innermost first. */
function runOn(literal: object, parents: object[] = []) {
	let child = literal as { parent?: object };
	for (const parent of parents) {
		child.parent = parent;
		child = parent as { parent?: object };
	}
	rules.noProseOutsideMessages.run(
		literal as unknown as Literal,
		{} as RuleContext,
	);
	return diagnostics.map(({ node }) => node);
}

const argumentOf = (callee: object | undefined, kind?: string) => [
	{ kind: "JS_CALL_ARGUMENT_LIST" },
	{ kind: "JS_CALL_ARGUMENTS" },
	call(callee, kind),
];

test.each([
	["text passed to nothing", text("That Handle is already taken"), []],
	[
		"text passed to a call that is not exempt",
		text("That Handle is already taken"),
		argumentOf(named("reject")),
	],
	[
		"text passed to a call without a callee",
		text("That Handle is already taken"),
		argumentOf(undefined),
	],
	[
		"text a wrapped function returns",
		text("No Profile has that Handle"),
		[{ kind: "JS_RETURN_STATEMENT" }, ...argumentOf(named("Effect.fn"))],
	],
	[
		"a template whose insertion is one of its words",
		template([null, " wallpapers"]),
		[],
	],
	[
		"a template whose words are separated by an escaped newline",
		template(["Unavailable.\\nRetry"]),
		[],
	],
])("reports %s", functionalDetailTests, (_name, literal, parents) => {
	expect(runOn(literal, parents)).toEqual([literal]);
});

test.each([
	["a code", text("upscale_avoided"), []],
	["a literal without a value", text(), []],
	["a tagged template", template(["select the profile"], named("sql")), []],
	["a template made only of insertions", template([null, " ", null]), []],
	[
		"a template whose adjacent insertions follow a prefix",
		template(["id:", null, " ", null]),
		[],
	],
	[
		"a log message",
		text("Initial picture import failed"),
		argumentOf(named("Effect.logError")),
	],
	[
		"a span annotation",
		text("profile picture retention"),
		argumentOf(named("Effect.annotateCurrentSpan")),
	],
	[
		"an Error message chosen by a condition",
		text("The store did not answer"),
		[
			{ kind: "JS_CONDITIONAL_EXPRESSION" },
			...argumentOf(named("Error"), "JS_NEW_EXPRESSION"),
		],
	],
	[
		"a service key given to the second call",
		text("the profile service"),
		argumentOf(call(named("Context.Service"))),
	],
])("leaves %s alone", functionalDetailTests, (_name, literal, parents) => {
	expect(runOn(literal, parents)).toEqual([]);
});
