import { expect, test } from "vitest";
import { functionalDetailTests } from "./helpers/tags.ts";
import { type Diagnostic, type LintCase, lint } from "./lint.ts";

// Real Biome parses each source, so these cases cover what the in-process
// AST tests cannot: parsed node shapes, reported locations and suppressions.
const capability = "apps/asset/src/capabilities/example/handler.ts";
const adapter = "apps/asset/src/adapters/example/store.ts";
const httpAdapter = "apps/asset/src/http/problem.ts";
const testFile = "apps/asset/test/example.test.ts";

interface SourceCase {
	label: string;
	rule: string;
	filename: string;
	source: string;
	start?: { line: number; column: number };
	advice?: readonly string[];
}

const rejected: readonly SourceCase[] = [
	{
		label: "unchecked as <Type> assertion",
		rule: "noTypeAssertion",
		filename: capability,
		source:
			"export function parse(input: unknown) { return input as { id: string }; }\n",
		start: { line: 1, column: 48 },
		advice: ["structural schema", "biome-ignore lint/plugin/noTypeAssertion:"],
	},
	{
		label: "noTypeAssertion suppression without rationale",
		rule: "noTypeAssertion",
		filename: capability,
		source: [
			"// biome-ignore lint/plugin/noTypeAssertion",
			"export function cast(input: unknown) { return input as number; }",
			"",
		].join("\n"),
	},
	{
		label: "Effect.runPromise call",
		rule: "noEffectRuntimeExecution",
		filename: capability,
		source:
			"export function run(Effect: { runPromise: (x: unknown) => unknown }, eff: unknown) { return Effect.runPromise(eff); }\n",
		start: { line: 1, column: 93 },
		advice: ["Effect.runPromise", "driving adapters or composition roots"],
	},
	{
		label: "Effect.runPromise value reference",
		rule: "noEffectRuntimeExecution",
		filename: "packages/factory-adapter-t3/src/example.ts",
		source:
			"export function choose(Effect: { runPromise: (x: unknown) => unknown }, custom?: (x: unknown) => unknown) { return custom ?? Effect.runPromise; }\n",
		start: { line: 1, column: 126 },
		advice: ["Effect.runPromise"],
	},
	{
		label: "Effect.logError with a bare message",
		rule: "requireEffectLogErrorCause",
		filename: "apps/asset/src/adapters/authors/example.ts",
		source:
			"export function log(Effect: { logError: (...a: unknown[]) => unknown }) { return Effect.logError('Provider unavailable'); }\n",
		start: { line: 1, column: 82 },
		advice: ["structured failure cause context"],
	},
	{
		label: "throw new Error",
		rule: "noPlainError",
		filename: "apps/asset/src/capabilities/sources/example.ts",
		source: "export function fail() { throw new Error('boom'); }\n",
		start: { line: 1, column: 32 },
		advice: [
			"application-owned tagged errors",
			"biome-ignore lint/plugin/noPlainError:",
		],
	},
	{
		label: "noPlainError suppression without rationale",
		rule: "noPlainError",
		filename: adapter,
		source: [
			"// biome-ignore lint/plugin/noPlainError",
			"export function fail() { throw new Error('boom'); }",
			"",
		].join("\n"),
	},
	{
		label: "about:blank problem type",
		rule: "noAboutBlankProblemType",
		filename: httpAdapter,
		source:
			'export const err = { type: "about:blank", status: 500, title: "Internal Error" };\n',
		start: { line: 1, column: 28 },
		advice: ["explicit, stable problem-type URI"],
	},
	{
		label: "noAboutBlankProblemType suppression without rationale",
		rule: "noAboutBlankProblemType",
		filename: httpAdapter,
		source: [
			"// biome-ignore lint/plugin/noAboutBlankProblemType",
			'export const fallback = "about:blank";',
			"",
		].join("\n"),
	},
	{
		label: "non-WallpaperDB problem-type URI in Problem Details object",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source:
			'export const err = { type: "https://example.com/problems/not-found", status: 404, title: "Not found" };\n',
		start: { line: 1, column: 28 },
		advice: [
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md",
			"biome-ignore lint/plugin/requireProblemDetailsTypeUri:",
		],
	},
	{
		label: "WallpaperDB problem-type URI missing .md suffix",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source:
			'export const err = { type: "https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/not-found", status: 404, title: "Not found" };\n',
		start: { line: 1, column: 28 },
		advice: ["lowercase kebab-case `<type>` slug"],
	},
	{
		label: "bare slug sent directly as application/problem+json",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"export function respond(reply: { code: (s: number) => { type: (t: string) => { send: (b: unknown) => unknown } } }) {",
			'  return reply.code(404).type("application/problem+json").send({ type: "not-found", status: 404, title: "Not found" });',
			"}",
			"",
		].join("\n"),
		start: { line: 2, column: 72 },
		advice: [
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md",
		],
	},
	{
		label: "bare slug returned from problem helper",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"export function problem(status: number) {",
			'  return { type: "not-found", status, title: "Not found" };',
			"}",
			"",
		].join("\n"),
		start: { line: 2, column: 18 },
		advice: [
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md",
		],
	},
	{
		label: "shorthand const with invalid problem-type URI",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"export function sendProblem(name: string) {",
			`  const type = \`https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/\${name}\`;`,
			'  return { type, status: 400, title: "Invalid request" };',
			"}",
			"",
		].join("\n"),
		start: { line: 3, column: 12 },
		advice: [
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md",
		],
	},
	{
		label: "ProblemDetailsError subclass with non-WallpaperDB type URI",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"abstract class ProblemDetailsError {}",
			"export class BadRequestError extends ProblemDetailsError {",
			'  readonly type = "https://example.com/problems/bad-request";',
			"}",
			"",
		].join("\n"),
		start: { line: 3, column: 19 },
		advice: [
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md",
		],
	},
	{
		label: "const conditional alias with invalid problem-type URI",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"export function build(missing: boolean) {",
			'  const typeUri = missing ? "https://example.com/problems/bad" : "https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/not-found.md";',
			'  return { type: typeUri, status: 404, title: "Not found" };',
			"}",
			"",
		].join("\n"),
		start: { line: 3, column: 18 },
		advice: [
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md",
		],
	},
	{
		label: "bare slug in conditional .send(...) with application/problem+json",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"export function respond(reply: { header: (k: string, v: string) => { send: (b: unknown) => unknown } }, missing: boolean) {",
			'  return reply.header("Content-Type", "application/problem+json").send(missing ? { type: "not-found", status: 404, title: "Not found" } : { type: "https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/gone.md", status: 410, title: "Gone" });',
			"}",
			"",
		].join("\n"),
		start: { line: 2, column: 90 },
		advice: [
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md",
		],
	},
	{
		label: "bare slug returned from class method named toProblem",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"export class AdapterError {",
			"  toProblem() {",
			'    return { type: "not-found", status: 404, title: "Not found" };',
			"  }",
			"}",
			"",
		].join("\n"),
		start: { line: 3, column: 20 },
		advice: [
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md",
		],
	},
	{
		label: "consecutive hyphens in dynamic problem-type URI template",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"export function problem(code: string) {",
			`  return { type: \`https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/factory--\${code}.md\`, status: 400, title: "Bad" };`,
			"}",
			"",
		].join("\n"),
		start: { line: 2, column: 18 },
		advice: ["lowercase kebab-case `<type>` slug"],
	},
	{
		label: "requireProblemDetailsTypeUri suppression without rationale",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			"export const err = {",
			"  // biome-ignore lint/plugin/requireProblemDetailsTypeUri",
			'  type: "https://example.com/problems/not-found",',
			"  status: 404,",
			'  title: "Not found",',
			"};",
			"",
		].join("\n"),
	},
	{
		label: "raw setTimeout sleep",
		rule: "noTestSetTimeout",
		filename: testFile,
		source:
			"export async function pause() { await new Promise((resolve) => setTimeout(resolve, 50)); }\n",
		start: { line: 1, column: 64 },
		advice: [
			"observable condition",
			"biome-ignore lint/plugin/noTestSetTimeout:",
		],
	},
	{
		label: "noTestSetTimeout suppression without rationale",
		rule: "noTestSetTimeout",
		filename: testFile,
		source: [
			"// biome-ignore lint/plugin/noTestSetTimeout",
			"export function later(fn: () => void) { return setTimeout(fn, 20); }",
			"",
		].join("\n"),
	},
];

const accepted: readonly SourceCase[] = [
	{
		label:
			"as const, unknown widening, satisfies and a documented noTypeAssertion suppression",
		rule: "noTypeAssertion",
		filename: capability,
		source: [
			'export const modes = ["vibe", "proportions"] as const;',
			"export const settings = { retries: 3 } satisfies { retries: number };",
			"export function parseJson(text: string) {",
			"  const raw = JSON.parse(text) as unknown;",
			"  const wrapped = raw as (unknown);",
			'  return typeof wrapped === "string" ? wrapped : "";',
			"}",
			"export function bridged(value: unknown): number {",
			"  // biome-ignore lint/plugin/noTypeAssertion: third-party typing limitation requires cast",
			"  return value as number;",
			"}",
			"",
		].join("\n"),
	},
	{
		label: "Effect composition and scoped FiberSet helpers",
		rule: "noEffectRuntimeExecution",
		filename: adapter,
		source: [
			"export function compose(Effect: { gen: (fn: () => unknown) => unknown }, FiberSet: { runtimePromise: (f: unknown) => () => unknown }, fibers: unknown) {",
			"  const run = FiberSet.runtimePromise(fibers);",
			"  return Effect.gen(() => run);",
			"}",
			"",
		].join("\n"),
	},
	{
		label: "Effect.logError with cause context, point-free use and logWarning",
		rule: "requireEffectLogErrorCause",
		filename: adapter,
		source: [
			"interface EffectLike {",
			"  logError: (...args: unknown[]) => { pipe: (...ops: unknown[]) => unknown };",
			"  logWarning: (msg: string) => unknown;",
			"  annotateLogs: (...args: unknown[]) => unknown;",
			"  tapError: (fn: unknown) => unknown;",
			"}",
			"export function validLogs(Effect: EffectLike, pipe: (...args: unknown[]) => unknown, cause: unknown, error: { cause: unknown }) {",
			"  Effect.logError(error);",
			"  Effect.logError('Delivery failed', cause);",
			"  Effect.logError('Persistence failed', { operation: 'save', cause: error.cause });",
			"  Effect.logError('Resize failed', { diagnostic: error.cause });",
			"  Effect.logError('Gateway failed').pipe(Effect.annotateLogs({ failures: [cause] }));",
			"  Effect.logError('Gateway failed').pipe(Effect.annotateLogs('cause', cause));",
			"  pipe(Effect.logError('Gateway failed'), Effect.annotateLogs({ cause }));",
			"  Effect.annotateLogs(Effect.logError('Gateway failed'), { cause });",
			"  Effect.tapError(Effect.logError);",
			"  Effect.logWarning('Non-error warning without cause');",
			"}",
			"",
		].join("\n"),
	},
	{
		label: "Data.TaggedError failure",
		rule: "noPlainError",
		filename: capability,
		source: [
			"import { Data } from 'effect';",
			"class DomainFailure extends Data.TaggedError('DomainFailure')<{ readonly message: string }> {}",
			"export function fail() { throw new DomainFailure({ message: 'failed' }); }",
			"",
		].join("\n"),
	},
	{
		label: "Effect.fail with a tagged error class",
		rule: "noPlainError",
		filename: capability,
		source: [
			"class DomainFailure extends Error { readonly _tag = 'DomainFailure'; }",
			"export function fail(Effect: { fail: (e: unknown) => unknown }) { return Effect.fail(new DomainFailure('failed')); }",
			"",
		].join("\n"),
	},
	{
		label: "instanceof Error classification",
		rule: "noPlainError",
		filename: capability,
		source:
			"export function isError(cause: unknown) { return cause instanceof Error; }\n",
	},
	{
		label: "documented noPlainError suppression",
		rule: "noPlainError",
		filename: capability,
		source: [
			"export function workerInterop() {",
			"  // biome-ignore lint/plugin/noPlainError: Node stream or worker IPC contract requires a plain Error",
			"  return new Error('interop');",
			"}",
			"",
		].join("\n"),
	},
	{
		label:
			"explicit problem-type URIs, about:blank prose and a documented suppression",
		rule: "noAboutBlankProblemType",
		filename: httpAdapter,
		source: [
			"/** RFC 9457 forbids defaulting to about:blank in WallpaperDB HTTP APIs. */",
			"export function problem(name: string, status: number) {",
			"  return {",
			`    type: \`https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/\${name}.md\`,`,
			"    status,",
			'    detail: "Problem Details responses must not use about:blank.",',
			"  };",
			"}",
			"export function nonProblemBlankUrl() {",
			"  // biome-ignore lint/plugin/noAboutBlankProblemType: explicit non-Problem-Details URL exception",
			'  return "about:blank";',
			"}",
			"",
		].join("\n"),
	},
	{
		label:
			"valid WallpaperDB Problem Details URIs, non-problem type fields, and documented suppression",
		rule: "requireProblemDetailsTypeUri",
		filename: httpAdapter,
		source: [
			'const problemBase = "https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/";',
			"export const staticProblem = {",
			'  type: "https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/generic-server.md",',
			"  status: 500,",
			'  title: "Internal server error",',
			"};",
			"export function dynamicProblem(name: string, status: number) {",
			`  const type = \`\${problemBase}\${name}.md\`;`,
			'  return { type, status, title: "Error" };',
			"}",
			"export function prefixedProblem(code: string, status: number) {",
			"  return {",
			`    type: \`https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/factory-v2-\${code}.md\`,`,
			"    status,",
			'    title: "Rejected",',
			"  };",
			"}",
			"export const slugTable = {",
			'  notFound: { status: 404, type: "not-found", title: "Not found" },',
			"} as const;",
			"export const domainEvent = {",
			'  type: "USER_CREATED",',
			'  status: "active",',
			'  title: "Welcome",',
			"};",
			"export const externalProblem = {",
			"  // biome-ignore lint/plugin/requireProblemDetailsTypeUri: third-party RFC 9457 type forwarded verbatim",
			'  type: "https://external.example.com/problems/rate-limited",',
			"  status: 429,",
			'  title: "Too many requests",',
			"};",
			"",
		].join("\n"),
	},
	{
		label:
			"observable waits, non-timer setTimeout methods, fake timers and a documented suppression",
		rule: "noTestSetTimeout",
		filename: testFile,
		source: [
			'import { setImmediate } from "node:timers/promises";',
			'import promiseTimers from "node:timers/promises";',
			"export async function validTest(",
			"  vi: { waitFor: (fn: () => void) => Promise<void>; useFakeTimers: (o: object) => void; spyOn: (o: object, m: string) => void },",
			"  socket: { setTimeout: (ms: number, fn: () => void) => void },",
			"  test: { setTimeout: (ms: number) => void },",
			"  fake: { setTimeout: (fn: () => void, ms: number) => void },",
			") {",
			"  test.setTimeout(60000);",
			'  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });',
			'  vi.spyOn(promiseTimers, "setTimeout");',
			"  socket.setTimeout(1000, () => {});",
			"  fake.setTimeout(() => {}, 50);",
			"  await vi.waitFor(() => {});",
			"  await setImmediate();",
			"  // biome-ignore lint/plugin/noTestSetTimeout: directly exercises timeout deadline mechanics",
			"  return setTimeout(() => {}, 100);",
			"}",
			"",
		].join("\n"),
	},
];

let cached: Diagnostic[][] | undefined;
function results() {
	cached ??= lint(
		[...rejected, ...accepted].map(
			({ source, filename }): LintCase => ({ source, filename }),
		),
	);
	return cached;
}

const ruleDiagnostics = (diagnostics: readonly Diagnostic[], rule: string) =>
	diagnostics.filter(
		(diagnostic) =>
			diagnostic.category === "plugin" &&
			diagnostic.message.startsWith(`${rule}:`),
	);

test.each(rejected.map((entry, index) => [entry.label, entry, index] as const))(
	"rejects %s",
	functionalDetailTests,
	(_, { rule, start, advice = [] }, index) => {
		const matches = ruleDiagnostics(results()[index], rule);
		expect(matches).toHaveLength(1);
		if (start) expect(matches[0].location?.start).toEqual(start);
		for (const text of advice) expect(matches[0].message).toContain(text);
	},
);

test.each(
	accepted.map(
		(entry, index) => [entry.label, entry, rejected.length + index] as const,
	),
)("accepts %s", functionalDetailTests, (_, __, index) => {
	expect(results()[index]).toStrictEqual([]);
});
