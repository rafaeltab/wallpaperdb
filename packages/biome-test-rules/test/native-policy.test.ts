import type { RuleContext } from "@biomejs/runtime/plugin";
import { beforeEach, expect, test } from "vitest";
import { diagnostics, loadRules } from "./biome-boundary.ts";
import { functionalDetailTests } from "./helpers/tags.ts";

const rules = await loadRules();

beforeEach(() => {
	diagnostics.length = 0;
});

function context(filePath: string): RuleContext {
	return { filePath } as RuleContext;
}

const importClause = (
	name: string,
	source = '"@wallpaperdb/vitest-config"',
) => ({
	kind: "JS_IMPORT_NAMED_CLAUSE",
	source: { valueToken: source },
	namedSpecifiers: {
		specifiers: [
			{
				kind: "JS_SHORTHAND_NAMED_IMPORT_SPECIFIER",
				localName: { kind: "JS_IDENTIFIER_BINDING", nameToken: name },
			},
		],
	},
});
const imported = (importClause: object | undefined) => ({
	kind: "JS_IMPORT",
	importClause,
});
const exported = (expression: object | undefined) => ({
	kind: "JS_EXPORT",
	exportClause: { kind: "JS_EXPORT_DEFAULT_EXPRESSION_CLAUSE", expression },
});
const called = (name: string) => ({
	kind: "JS_CALL_EXPRESSION",
	callee: { kind: "JS_IDENTIFIER_EXPRESSION", name: { valueToken: name } },
});

test.each([
	[
		"workspace native helper",
		"apps/api/vitest.config.ts",
		importClause("defineNativeConfig"),
		called("defineNativeConfig"),
		true,
	],
	[
		"Web helper in the Web workspace",
		"apps\\web\\vitest.config.ts",
		importClause("defineWebConfig"),
		called("defineWebConfig"),
		true,
	],
	[
		"Web helper in another workspace",
		"apps/api/vitest.config.ts",
		importClause("defineWebConfig"),
		called("defineWebConfig"),
		false,
	],
	[
		"helper from another module",
		"vitest.config.ts",
		importClause("defineNativeConfig", '"elsewhere"'),
		called("defineNativeConfig"),
		false,
	],
	[
		"type-only import",
		"vitest.config.ts",
		{ ...importClause("defineNativeConfig"), typeToken: "type" },
		called("defineNativeConfig"),
		false,
	],
	[
		"import without specifiers",
		"vitest.config.ts",
		{ ...importClause("defineNativeConfig"), namedSpecifiers: undefined },
		called("defineNativeConfig"),
		false,
	],
	[
		"missing import clause",
		"vitest.config.ts",
		undefined,
		called("defineNativeConfig"),
		false,
	],
	[
		"non-call export",
		"vitest.config.ts",
		importClause("defineNativeConfig"),
		{ kind: "JS_OBJECT_EXPRESSION" },
		false,
	],
	[
		"missing default expression",
		"vitest.config.ts",
		importClause("defineNativeConfig"),
		undefined,
		false,
	],
	[
		"member call",
		"vitest.config.ts",
		importClause("defineNativeConfig"),
		{
			kind: "JS_CALL_EXPRESSION",
			callee: { kind: "JS_STATIC_MEMBER_EXPRESSION" },
		},
		false,
	],
] as const)(
	"checks the default config export with %s",
	functionalDetailTests,
	(_, filePath, clause, expression, accepted) => {
		const module = {
			kind: "JS_MODULE",
			items: [imported(clause), { kind: "JS_EXPORT" }, exported(expression)],
		};
		rules.requireNativeVitestConfig.run(
			module as unknown as Parameters<
				typeof rules.requireNativeVitestConfig.run
			>[0],
			context(filePath),
		);
		if (accepted) expect(diagnostics).toEqual([]);
		else {
			expect(diagnostics).toEqual([
				expect.objectContaining({
					severity: "error",
					message: expect.stringContaining("requireNativeVitestConfig:"),
				}),
			]);
			expect(diagnostics[0].node).toBe(module);
		}
	},
);

test.each([
	[
		"quoted property",
		"JS_PROPERTY_OBJECT_MEMBER",
		{ kind: "JS_LITERAL_MEMBER_NAME", value: "'nodeLoader'" },
		true,
	],
	[
		"shorthand property",
		"JS_SHORTHAND_PROPERTY_OBJECT_MEMBER",
		{ kind: "JS_REFERENCE_IDENTIFIER", valueToken: "viteModuleRunner" },
		true,
	],
	[
		"static computed property",
		"JS_PROPERTY_OBJECT_MEMBER",
		{
			kind: "JS_COMPUTED_MEMBER_NAME",
			expression: {
				kind: "JS_STRING_LITERAL_EXPRESSION",
				valueToken: '"nodeLoader"',
			},
		},
		true,
	],
	[
		"dynamic computed property",
		"JS_PROPERTY_OBJECT_MEMBER",
		{
			kind: "JS_COMPUTED_MEMBER_NAME",
			expression: { kind: "JS_IDENTIFIER_EXPRESSION" },
		},
		false,
	],
	[
		"ordinary property",
		"JS_PROPERTY_OBJECT_MEMBER",
		{ kind: "JS_LITERAL_MEMBER_NAME", value: "pool" },
		false,
	],
	["missing property name", "JS_PROPERTY_OBJECT_MEMBER", undefined, false],
] as const)(
	"checks runner overrides in a %s",
	functionalDetailTests,
	(_, kind, name, rejected) => {
		const member = { kind, name };
		rules.noVitestRunnerOverride.run(
			member as unknown as Parameters<
				typeof rules.noVitestRunnerOverride.run
			>[0],
			context("vitest.config.ts"),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(member);
			expect(diagnostics[0].severity).toBe("error");
		}
	},
);

const sync = { kind: "JS_IDENTIFIER_EXPRESSION" };
const awaited = { kind: "JS_AWAIT_EXPRESSION" };
const delegated = { kind: "JS_YIELD_EXPRESSION", argument: { starToken: "*" } };
const conditional = (
	consequent: object | undefined,
	alternate: object | undefined,
) => ({
	kind: "JS_CONDITIONAL_EXPRESSION",
	consequent,
	alternate,
});
const parens = (expression: object) => ({
	kind: "JS_PARENTHESIZED_EXPRESSION",
	expression,
});

test.each([
	["both await", conditional(parens(parens(awaited)), awaited), true],
	["both delegated yield", conditional(delegated, delegated), true],
	["different suspension", conditional(awaited, delegated), false],
	[
		"ordinary yield",
		conditional(delegated, { kind: "JS_YIELD_EXPRESSION", argument: {} }),
		false,
	],
	["one arm is synchronous", conditional(sync, awaited), false],
	["absent initializer", undefined, false],
	["not a conditional", sync, false],
] as const)(
	"checks split suspension with %s",
	functionalDetailTests,
	(_, expression, rejected) => {
		const input = {
			kind: "JS_VARIABLE_DECLARATOR",
			initializer: expression ? { expression } : undefined,
		};
		rules.noSplitSuspensionInInitializer.run(
			input as unknown as Parameters<
				typeof rules.noSplitSuspensionInInitializer.run
			>[0],
			context("src/example.ts"),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(expression);
			expect(diagnostics[0].severity).toBe("warning");
		}
	},
);

test.each([
	[
		"mixed await",
		conditional(awaited, sync),
		{ kind: "JS_IF_STATEMENT" },
		true,
	],
	[
		"explicit else",
		conditional(awaited, sync),
		{ kind: "JS_IF_STATEMENT", elseClause: {} },
		false,
	],
	[
		"unrelated next statement",
		conditional(awaited, sync),
		{ kind: "JS_EXPRESSION_STATEMENT" },
		false,
	],
	[
		"both await",
		conditional(awaited, awaited),
		{ kind: "JS_IF_STATEMENT" },
		false,
	],
	[
		"missing alternate",
		conditional(awaited, undefined),
		{ kind: "JS_IF_STATEMENT" },
		false,
	],
] as const)(
	"checks the adjacent guard with %s",
	functionalDetailTests,
	(_, expression, guard, rejected) => {
		const previous = {
			kind: "JS_VARIABLE_STATEMENT",
			declaration: { declarators: [{ initializer: { expression } }] },
		};
		const list = {
			children: () => [{ kind: "JS_EXPRESSION_STATEMENT" }, previous, guard],
		};
		rules.noMixedAwaitBeforeImplicitElse.run(
			list as unknown as Parameters<
				typeof rules.noMixedAwaitBeforeImplicitElse.run
			>[0],
			context("src/example.ts"),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(guard);
			expect(diagnostics[0].severity).toBe("warning");
		}
	},
);

const constType = {
	kind: "TS_REFERENCE_TYPE",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken: "const" },
};
const genericConstType = {
	kind: "TS_REFERENCE_TYPE",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken: "const" },
	typeArguments: { kind: "TS_TYPE_ARGUMENTS" },
};
const unknownType = { kind: "TS_UNKNOWN_TYPE" };
const parenthesizedUnknownType = {
	kind: "TS_PARENTHESIZED_TYPE",
	ty: unknownType,
};
const referenceType = (name: string) => ({
	kind: "TS_REFERENCE_TYPE",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken: name },
});

test.each([
	[
		"unchecked as Type expression",
		"TS_AS_EXPRESSION",
		referenceType("User"),
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"as any expression",
		"TS_AS_EXPRESSION",
		{ kind: "TS_ANY_TYPE" },
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"as const expression",
		"TS_AS_EXPRESSION",
		constType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"generic const type reference",
		"TS_AS_EXPRESSION",
		genericConstType,
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"as unknown widening expression",
		"TS_AS_EXPRESSION",
		unknownType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"as (unknown) parenthesized widening",
		"TS_AS_EXPRESSION",
		parenthesizedUnknownType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"angle-bracket assertion to type",
		"TS_TYPE_ASSERTION_EXPRESSION",
		referenceType("User"),
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"angle-bracket const assertion",
		"TS_TYPE_ASSERTION_EXPRESSION",
		constType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"angle-bracket unknown assertion",
		"TS_TYPE_ASSERTION_EXPRESSION",
		unknownType,
		"apps/asset/src/handler.ts",
		false,
	],
	[
		"as assignment to type",
		"TS_AS_ASSIGNMENT",
		referenceType("User"),
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"as assignment to unknown",
		"TS_AS_ASSIGNMENT",
		unknownType,
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"angle-bracket assignment to unknown",
		"TS_TYPE_ASSERTION_ASSIGNMENT",
		unknownType,
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"missing target type node",
		"TS_AS_EXPRESSION",
		undefined,
		"apps/asset/src/handler.ts",
		true,
	],
	[
		"vendored crap-typescript-core source (POSIX)",
		"TS_AS_EXPRESSION",
		referenceType("User"),
		"/repo/packages/crap-typescript-core/src/utils.ts",
		false,
	],
	[
		"vendored istanbul-lib-coverage source (Windows)",
		"TS_AS_EXPRESSION",
		referenceType("User"),
		"C:\\repo\\packages\\istanbul-lib-coverage\\src\\coverage.ts",
		false,
	],
	[
		"non-vendored config in crap-typescript-core",
		"TS_AS_EXPRESSION",
		referenceType("User"),
		"packages/crap-typescript-core/vitest.config.ts",
		true,
	],
] as const)(
	"checks noTypeAssertion for %s",
	functionalDetailTests,
	(_, kind, ty, filePath, rejected) => {
		const assertion = { kind, ty };
		rules.noTypeAssertion.run(
			assertion as unknown as Parameters<typeof rules.noTypeAssertion.run>[0],
			context(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(assertion);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("noTypeAssertion:");
			expect(diagnostics[0].message).toContain(
				"biome-ignore lint/plugin/noTypeAssertion:",
			);
		}
	},
);

const identifier = (name: string) => ({
	kind: "JS_IDENTIFIER_EXPRESSION",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken: name },
});
const stringLiteral = (value: string) => ({
	kind: "JS_STRING_LITERAL_EXPRESSION",
	valueToken: JSON.stringify(value),
});
const staticMember = (object: object | undefined, property: string) => ({
	kind: "JS_STATIC_MEMBER_EXPRESSION",
	object,
	member: { kind: "JS_NAME", valueToken: property },
});
const computedMember = (object: object | undefined, member: object) => ({
	kind: "JS_COMPUTED_MEMBER_EXPRESSION",
	object,
	member,
});
const callExpr = (
	callee: object | undefined,
	args: readonly object[] = [],
	parent?: object,
) => ({
	kind: "JS_CALL_EXPRESSION",
	callee,
	arguments: { kind: "JS_CALL_ARGUMENTS", args },
	parent,
});
const objectExpr = (members: readonly object[]) => ({
	kind: "JS_OBJECT_EXPRESSION",
	members,
});
const propMember = (key: string, value: object, quoted = false) => ({
	kind: "JS_PROPERTY_OBJECT_MEMBER",
	name: {
		kind: "JS_LITERAL_MEMBER_NAME",
		value: quoted ? JSON.stringify(key) : key,
	},
	value,
});
const shorthandMember = (key: string) => ({
	kind: "JS_SHORTHAND_PROPERTY_OBJECT_MEMBER",
	name: { kind: "JS_REFERENCE_IDENTIFIER", valueToken: key },
});

test.each([
	[
		"Effect.runPromise in capability",
		staticMember(identifier("Effect"), "runPromise"),
		"/repo/apps/asset/src/capabilities/sources/implementation.ts",
		true,
	],
	[
		"Effect.runPromise in capability under ancestor test directory",
		staticMember(identifier("Effect"), "runPromise"),
		"/home/ci/test/wallpaperdb/apps/asset/src/capabilities/sources/implementation.ts",
		true,
	],
	[
		"Effect.runSync in driven adapter under ancestor tests directory",
		staticMember(identifier("Effect"), "runSync"),
		"/tmp/tests/repo/apps/wallpaper/src/adapters/workflow/index.ts",
		true,
	],
	[
		"Effect.runSync in driven adapter",
		staticMember(identifier("Effect"), "runSync"),
		"/repo/apps/wallpaper/src/adapters/workflow/index.ts",
		true,
	],
	[
		"Effect.runFork in capability",
		staticMember(identifier("Effect"), "runFork"),
		"packages/factory-capabilities/src/capabilities/job/implementation.ts",
		true,
	],
	[
		"Effect.runCallback in driven adapter",
		staticMember(identifier("Effect"), "runCallback"),
		"apps/gateway/src/adapters/redis/index.ts",
		true,
	],
	[
		"Effect.runPromiseExit in capability",
		staticMember(identifier("Effect"), "runPromiseExit"),
		"apps/ingestor/src/capabilities/ingestion/implementation.ts",
		true,
	],
	[
		"Effect.runSyncExit in driven adapter",
		staticMember(identifier("Effect"), "runSyncExit"),
		"apps/user/src/adapters/profiles/index.ts",
		true,
	],
	[
		"Effect.runPromiseWith in driven adapter",
		staticMember(identifier("Effect"), "runPromiseWith"),
		"packages/factory-adapter-github/src/implementation.ts",
		true,
	],
	[
		"Effect.runSyncWith in driven adapter (Windows path)",
		staticMember(identifier("Effect"), "runSyncWith"),
		"C:\\repo\\packages\\factory-adapter-t3\\src\\planner.ts",
		true,
	],
	[
		"Effect.runForkWith in capability",
		staticMember(identifier("Effect"), "runForkWith"),
		"apps/asset/src/capabilities/cleanup/implementation.ts",
		true,
	],
	[
		"Effect.runCallbackWith in driven adapter",
		staticMember(identifier("Effect"), "runCallbackWith"),
		"apps/asset/src/adapters/events/broker.ts",
		true,
	],
	[
		"Effect.runPromiseExitWith in capability",
		staticMember(identifier("Effect"), "runPromiseExitWith"),
		"apps/asset/src/capabilities/delivery/implementation.ts",
		true,
	],
	[
		"Effect.runSyncExitWith in driven adapter",
		staticMember(identifier("Effect"), "runSyncExitWith"),
		"apps/asset/src/adapters/sources/storage.ts",
		true,
	],
	[
		"Runtime.runPromise in driven adapter",
		staticMember(identifier("Runtime"), "runPromise"),
		"apps/asset/src/adapters/sources/postgres.ts",
		true,
	],
	[
		"computed Effect['runPromise'] in capability",
		computedMember(identifier("Effect"), stringLiteral("runPromise")),
		"apps/asset/src/capabilities/sources/implementation.ts",
		true,
	],
	[
		"parenthesized Effect object in capability",
		staticMember(
			{ kind: "JS_PARENTHESIZED_EXPRESSION", expression: identifier("Effect") },
			"runPromise",
		),
		"apps/asset/src/capabilities/sources/implementation.ts",
		true,
	],
	[
		"non-runner Effect.gen in capability",
		staticMember(identifier("Effect"), "gen"),
		"apps/asset/src/capabilities/sources/implementation.ts",
		false,
	],
	[
		"unrelated runtime.runPromise in driven adapter",
		staticMember(identifier("runtime"), "runPromise"),
		"apps/asset/src/adapters/sources/postgres.ts",
		false,
	],
	[
		"dynamic computed member on Effect",
		computedMember(identifier("Effect"), identifier("method")),
		"apps/asset/src/capabilities/sources/implementation.ts",
		false,
	],
	[
		"Effect.runPromise in HTTP driving adapter",
		staticMember(identifier("Effect"), "runPromise"),
		"apps/gateway/src/http/index.ts",
		false,
	],
	[
		"Effect.runSync in composition root",
		staticMember(identifier("Effect"), "runSync"),
		"apps/factory/src/composition/implementation.ts",
		false,
	],
	[
		"Effect.runSync in executable entry point",
		staticMember(identifier("Effect"), "runSync"),
		"apps/gateway/src/config.ts",
		false,
	],
	[
		"Effect.runPromise in colocated test inside adapters",
		staticMember(identifier("Effect"), "runPromise"),
		"apps/gateway/src/adapters/opensearch/documents.test.ts",
		false,
	],
	[
		"Effect.runPromise in test directory",
		staticMember(identifier("Effect"), "runPromise"),
		"apps/asset/test/capabilities/sources.ts",
		false,
	],
	[
		"Effect.runPromise in frontend apps/web",
		staticMember(identifier("Effect"), "runPromise"),
		"apps/web/src/capabilities/example/handler.ts",
		false,
	],
	[
		"Effect.runPromise in apps/web-e2e",
		staticMember(identifier("Effect"), "runPromise"),
		"apps/web-e2e/src/adapters/example.ts",
		false,
	],
	[
		"Effect.runFork in Factory store driven adapter package",
		staticMember(identifier("Effect"), "runFork"),
		"/repo/packages/factory-adapter-store/src/attempts.ts",
		true,
	],
	[
		"Effect.runSync in Factory git driven adapter package",
		staticMember(identifier("Effect"), "runSync"),
		"packages/factory-adapter-git/src/clock.ts",
		true,
	],
	[
		"Effect.runPromise in Factory platform shared adapter package",
		staticMember(identifier("Effect"), "runPromise"),
		"packages/factory-platform/src/process.ts",
		true,
	],
	[
		"Effect.runSync in Factory platform (Windows path)",
		staticMember(identifier("Effect"), "runSync"),
		"C:\\repo\\packages\\factory-platform\\src\\durable.ts",
		true,
	],
	[
		"Effect.runPromise in Factory platform package tests",
		staticMember(identifier("Effect"), "runPromise"),
		"packages/factory-platform/test/durable.test.ts",
		false,
	],
	[
		"Effect.runPromise in Factory driven adapter package tests",
		staticMember(identifier("Effect"), "runPromise"),
		"packages/factory-adapter-github/test/fixtures/requests.ts",
		false,
	],
	[
		"Effect.runPromise in Factory frontend package",
		staticMember(identifier("Effect"), "runPromise"),
		"packages/factory-frontend/src/adapters/example.ts",
		false,
	],
	[
		"Effect.runPromise in Factory HTTP contract package",
		staticMember(identifier("Effect"), "runPromise"),
		"packages/factory-http-contract/src/server.ts",
		false,
	],
	[
		"Effect.runPromise in Factory test fixtures package",
		staticMember(identifier("Effect"), "runPromise"),
		"packages/factory-test-fixtures/src/protocol.ts",
		false,
	],
	[
		"Effect.runPromise in shared library package",
		staticMember(identifier("Effect"), "runPromise"),
		"packages/connections/src/adapters/example.ts",
		false,
	],
	[
		"Effect.runPromise in nested src under Factory adapter package tests",
		staticMember(identifier("Effect"), "runPromise"),
		"packages/factory-adapter-github/test/src/example.ts",
		false,
	],
	[
		"Effect.runPromise in repository scripts",
		staticMember(identifier("Effect"), "runPromise"),
		"scripts/adapters/example.ts",
		false,
	],
	[
		"Effect.runPromise in app scripts",
		staticMember(identifier("Effect"), "runPromise"),
		"apps/asset/scripts/adapters/example.ts",
		false,
	],
] as const)(
	"checks noEffectRuntimeExecution for %s",
	functionalDetailTests,
	(_, member, filePath, rejected) => {
		rules.noEffectRuntimeExecution.run(
			member as unknown as Parameters<
				typeof rules.noEffectRuntimeExecution.run
			>[0],
			context(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(member);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("noEffectRuntimeExecution:");
		}
	},
);

function pipedLogError(
	logArgs: readonly object[],
	pipeArgs: readonly object[],
) {
	const logCall = callExpr(
		staticMember(identifier("Effect"), "logError"),
		logArgs,
	);
	const pipeMember = staticMember(logCall, "pipe");
	const pipeCall = callExpr(pipeMember, pipeArgs);
	logCall.parent = pipeMember;
	(pipeMember as { parent?: object }).parent = pipeCall;
	return logCall;
}

function functionPipedLogError(
	logArgs: readonly object[],
	pipeArgs: readonly object[],
) {
	const logCall = callExpr(
		staticMember(identifier("Effect"), "logError"),
		logArgs,
	);
	const argList = { kind: "JS_CALL_ARGUMENT_LIST" };
	const argsNode = { kind: "JS_CALL_ARGUMENTS", args: [logCall, ...pipeArgs] };
	const pipeCall = {
		kind: "JS_CALL_EXPRESSION",
		callee: identifier("pipe"),
		arguments: argsNode,
	};
	logCall.parent = argList;
	(argList as { parent?: object }).parent = argsNode;
	(argsNode as { parent?: object }).parent = pipeCall;
	return logCall;
}

function dataFirstAnnotatedLogError(
	logArgs: readonly object[],
	annotationArgs: readonly object[],
) {
	const logCall = callExpr(
		staticMember(identifier("Effect"), "logError"),
		logArgs,
	);
	const argList = { kind: "JS_CALL_ARGUMENT_LIST" };
	const argsNode = {
		kind: "JS_CALL_ARGUMENTS",
		args: [logCall, ...annotationArgs],
	};
	const annotateCall = {
		kind: "JS_CALL_EXPRESSION",
		callee: staticMember(identifier("Effect"), "annotateLogs"),
		arguments: argsNode,
	};
	logCall.parent = argList;
	(argList as { parent?: object }).parent = argsNode;
	(argsNode as { parent?: object }).parent = annotateCall;
	return logCall;
}

function dataLastAppliedAnnotatedLogError(
	logArgs: readonly object[],
	annotationArgs: readonly object[],
) {
	const logCall = callExpr(
		staticMember(identifier("Effect"), "logError"),
		logArgs,
	);
	const argList = { kind: "JS_CALL_ARGUMENT_LIST" };
	const argsNode = { kind: "JS_CALL_ARGUMENTS", args: [logCall] };
	const outerCall = {
		kind: "JS_CALL_EXPRESSION",
		callee: callExpr(
			staticMember(identifier("Effect"), "annotateLogs"),
			annotationArgs,
		),
		arguments: argsNode,
	};
	logCall.parent = argList;
	(argList as { parent?: object }).parent = argsNode;
	(argsNode as { parent?: object }).parent = outerCall;
	return logCall;
}

test.each([
	[
		"zero arguments",
		callExpr(staticMember(identifier("Effect"), "logError"), []),
		"apps/asset/src/adapters/events/broker.ts",
		true,
	],
	[
		"bare message string",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Provider unavailable"),
		]),
		"apps/asset/src/adapters/authors/clerk.ts",
		true,
	],
	[
		"bare message string under ancestor test directory",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Provider unavailable"),
		]),
		"/home/ci/test/wallpaperdb/apps/asset/src/monitor.ts",
		true,
	],
	[
		"bare message string under ancestor specs directory",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Provider unavailable"),
		]),
		"/tmp/specs/repo/apps/asset/src/adapters/authors/clerk.ts",
		true,
	],
	[
		"bare template literal message",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			{ kind: "JS_TEMPLATE_EXPRESSION" },
		]),
		"apps/asset/src/monitor.ts",
		true,
	],
	[
		"concatenated message string",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			{
				kind: "JS_BINARY_EXPRESSION",
				operatorToken: "+",
				left: stringLiteral("Failed: "),
				right: identifier("reason"),
			},
		]),
		"apps/asset/src/monitor.ts",
		true,
	],
	[
		"conditional of two string literals",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			{
				kind: "JS_CONDITIONAL_EXPRESSION",
				consequent: stringLiteral("Failed A"),
				alternate: stringLiteral("Failed B"),
			},
		]),
		"apps/asset/src/monitor.ts",
		true,
	],
	[
		"primitive non-string literal",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			{ kind: "JS_NUMBER_LITERAL_EXPRESSION", valueToken: "500" },
		]),
		"apps/asset/src/monitor.ts",
		true,
	],
	[
		"message plus plain string detail",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Failed"),
			stringLiteral("retrying"),
		]),
		"apps/asset/src/monitor.ts",
		true,
	],
	[
		"message plus object without cause key",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Recovery failed"),
			objectExpr([propMember("operation", identifier("name"))]),
		]),
		"apps/ingestor/src/workers.ts",
		true,
	],
	[
		"message plus object with undefined cause value",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Recovery failed"),
			objectExpr([propMember("cause", identifier("undefined"))]),
		]),
		"apps/ingestor/src/workers.ts",
		true,
	],
	[
		"message plus object with null cause value",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Recovery failed"),
			objectExpr([propMember("cause", { kind: "JS_NULL_LITERAL_EXPRESSION" })]),
		]),
		"apps/ingestor/src/workers.ts",
		true,
	],
	[
		"message plus object with empty string cause value",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Recovery failed"),
			objectExpr([propMember("cause", stringLiteral(""))]),
		]),
		"apps/ingestor/src/workers.ts",
		true,
	],
	[
		"computed Effect['logError'] with bare message",
		callExpr(computedMember(identifier("Effect"), stringLiteral("logError")), [
			stringLiteral("Provider unavailable"),
		]),
		"apps/asset/src/adapters/authors/clerk.ts",
		true,
	],
	[
		"piped with Effect.annotateLogs lacking cause",
		pipedLogError(
			[stringLiteral("Failed")],
			[
				callExpr(staticMember(identifier("Effect"), "annotateLogs"), [
					objectExpr([propMember("operation", identifier("name"))]),
				]),
			],
		),
		"apps/gateway/src/bootstrap.ts",
		true,
	],
	[
		"piped with Effect.annotateLogs key/value lacking cause key",
		pipedLogError(
			[stringLiteral("Failed")],
			[
				callExpr(staticMember(identifier("Effect"), "annotateLogs"), [
					stringLiteral("operation"),
					identifier("name"),
				]),
			],
		),
		"apps/gateway/src/bootstrap.ts",
		true,
	],
	[
		"single error identifier argument",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			identifier("error"),
		]),
		"packages/factory-adapter-github/src/implementation.ts",
		false,
	],
	[
		"message plus cause identifier",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Delivery failed"),
			identifier("cause"),
		]),
		"apps/asset/src/adapters/events/consumer.ts",
		false,
	],
	[
		"message plus object with shorthand cause",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("DB check failed"),
			objectExpr([shorthandMember("cause")]),
		]),
		"apps/tags/src/adapters/dependencies/index.ts",
		false,
	],
	[
		"message plus object with quoted diagnostic key",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Resize failed"),
			objectExpr([propMember("diagnostic", identifier("detail"), true)]),
		]),
		"apps/asset/src/adapters/assets/index.ts",
		false,
	],
	[
		"message plus object with computed cause key",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Resize failed"),
			objectExpr([
				{
					kind: "JS_PROPERTY_OBJECT_MEMBER",
					name: {
						kind: "JS_COMPUTED_MEMBER_NAME",
						expression: stringLiteral("cause"),
					},
					value: identifier("detail"),
				},
			]),
		]),
		"apps/asset/src/adapters/assets/index.ts",
		false,
	],
	[
		"message plus object with dynamic computed key and no cause",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Resize failed"),
			objectExpr([
				{
					kind: "JS_PROPERTY_OBJECT_MEMBER",
					name: {
						kind: "JS_COMPUTED_MEMBER_NAME",
						expression: identifier("key"),
					},
					value: identifier("detail"),
				},
				{ kind: "JS_METHOD_OBJECT_MEMBER" },
			]),
		]),
		"apps/asset/src/adapters/assets/index.ts",
		true,
	],
	[
		"parenthesized logError piped with spread and non-cause annotation",
		(() => {
			const logCall = callExpr(staticMember(identifier("Effect"), "logError"), [
				stringLiteral("Failed"),
			]);
			const paren = {
				kind: "JS_PARENTHESIZED_EXPRESSION",
				expression: logCall,
			};
			const pipeMember = staticMember(paren, "pipe");
			const pipeCall = callExpr(pipeMember, [
				{ kind: "JS_SPREAD", argument: identifier("ops") },
				callExpr(staticMember(identifier("Effect"), "as"), [
					{ kind: "JS_BOOLEAN_LITERAL_EXPRESSION", valueToken: "false" },
				]),
			]);
			const outerPipeMember = staticMember(pipeCall, "pipe");
			const outerPipeCall = callExpr(outerPipeMember, [
				callExpr(staticMember(identifier("Effect"), "annotateLogs"), [
					{ kind: "JS_SPREAD", argument: identifier("extra") },
				]),
			]);
			logCall.parent = paren;
			(paren as { parent?: object }).parent = pipeMember;
			(pipeMember as { parent?: object }).parent = pipeCall;
			pipeCall.parent = outerPipeMember;
			(outerPipeMember as { parent?: object }).parent = outerPipeCall;
			return logCall;
		})(),
		"apps/gateway/src/bootstrap.ts",
		false,
	],
	[
		"logError matched by text identity in function pipe",
		(() => {
			const logCall = {
				...callExpr(staticMember(identifier("Effect"), "logError"), [
					stringLiteral("Failed"),
				]),
				text: 'Effect.logError("Failed")',
			};
			const clonedFirst = { ...logCall };
			const argList = { kind: "JS_CALL_ARGUMENT_LIST" };
			const argsNode = {
				kind: "JS_CALL_ARGUMENTS",
				args: [
					clonedFirst,
					callExpr(staticMember(identifier("Effect"), "annotateLogs"), [
						objectExpr([shorthandMember("cause")]),
					]),
				],
			};
			const pipeCall = {
				kind: "JS_CALL_EXPRESSION",
				callee: staticMember(identifier("Function"), "pipe"),
				arguments: argsNode,
			};
			logCall.parent = argList;
			(argList as { parent?: object }).parent = argsNode;
			(argsNode as { parent?: object }).parent = pipeCall;
			return logCall;
		})(),
		"apps/gateway/src/bootstrap.ts",
		false,
	],
	[
		"data-first Effect.annotateLogs lacking cause",
		dataFirstAnnotatedLogError(
			[stringLiteral("Gateway failed")],
			[objectExpr([propMember("operation", identifier("name"))])],
		),
		"apps/gateway/src/bootstrap.ts",
		true,
	],
	[
		"function pipe lacking cause",
		functionPipedLogError(
			[stringLiteral("Gateway failed")],
			[
				callExpr(staticMember(identifier("Effect"), "as"), [
					{ kind: "JS_BOOLEAN_LITERAL_EXPRESSION", valueToken: "false" },
				]),
			],
		),
		"apps/gateway/src/bootstrap.ts",
		true,
	],
	[
		"message plus object with spread context",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Failed"),
			objectExpr([{ kind: "JS_SPREAD", argument: identifier("context") }]),
		]),
		"apps/asset/src/adapters/assets/index.ts",
		false,
	],
	[
		"message plus spread call argument",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Failed"),
			{ kind: "JS_SPREAD", argument: identifier("details") },
		]),
		"apps/asset/src/adapters/assets/index.ts",
		false,
	],
	[
		"piped with Effect.annotateLogs object containing failures",
		pipedLogError(
			[stringLiteral("Gateway failed")],
			[
				callExpr(staticMember(identifier("Effect"), "annotateLogs"), [
					objectExpr([propMember("failures", identifier("reasons"))]),
				]),
			],
		),
		"apps/gateway/src/bootstrap.ts",
		false,
	],
	[
		"piped with Effect.annotateLogs key/value cause",
		pipedLogError(
			[stringLiteral("Gateway failed")],
			[
				callExpr(staticMember(identifier("Effect"), "annotateLogs"), [
					stringLiteral("cause"),
					identifier("error"),
				]),
			],
		),
		"apps/gateway/src/bootstrap.ts",
		false,
	],
	[
		"piped with Effect.annotateLogs dynamic variable",
		pipedLogError(
			[stringLiteral("Gateway failed")],
			[
				callExpr(staticMember(identifier("Effect"), "annotateLogs"), [
					identifier("annotations"),
				]),
			],
		),
		"apps/gateway/src/bootstrap.ts",
		false,
	],
	[
		"function pipe with Effect.annotateLogs cause",
		functionPipedLogError(
			[stringLiteral("Gateway failed")],
			[
				callExpr(staticMember(identifier("Effect"), "annotateLogs"), [
					objectExpr([shorthandMember("cause")]),
				]),
			],
		),
		"apps/gateway/src/bootstrap.ts",
		false,
	],
	[
		"data-first Effect.annotateLogs with cause object",
		dataFirstAnnotatedLogError(
			[stringLiteral("Gateway failed")],
			[objectExpr([shorthandMember("cause")])],
		),
		"apps/gateway/src/bootstrap.ts",
		false,
	],
	[
		"data-last Effect.annotateLogs curried call with cause",
		dataLastAppliedAnnotatedLogError(
			[stringLiteral("Gateway failed")],
			[stringLiteral("cause"), identifier("error")],
		),
		"apps/gateway/src/bootstrap.ts",
		false,
	],
	[
		"Effect.logWarning is ignored",
		callExpr(staticMember(identifier("Effect"), "logWarning"), [
			stringLiteral("Heads up"),
		]),
		"apps/asset/src/monitor.ts",
		false,
	],
	[
		"frontend apps/web is excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Client error"),
		]),
		"apps/web/src/lib/logger.ts",
		false,
	],
	[
		"apps/web-e2e is excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("E2E error"),
		]),
		"apps/web-e2e/src/verify-environment.ts",
		false,
	],
	[
		"Factory frontend package is excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("UI error"),
		]),
		"packages/factory-frontend/src/canvas/canvas.tsx",
		false,
	],
	[
		"Factory driven adapter package is checked",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Adapter failed"),
		]),
		"packages/factory-adapter-t3/src/planner.ts",
		true,
	],
	[
		"Factory capabilities package is checked",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Capability failed"),
		]),
		"/repo/packages/factory-capabilities/src/capabilities/job/implementation.ts",
		true,
	],
	[
		"Factory platform package is checked",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Platform failed"),
		]),
		"packages/factory-platform/src/durable.ts",
		true,
	],
	[
		"Factory capabilities package tests are excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Fixture failed"),
		]),
		"packages/factory-capabilities/test/fixtures/job.ts",
		false,
	],
	[
		"Factory test fixtures package is excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Fixture failed"),
		]),
		"packages/factory-test-fixtures/src/protocol.ts",
		false,
	],
	[
		"shared library package is excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Library failed"),
		]),
		"packages/telemetry/src/index.ts",
		false,
	],
	[
		"repository scripts is excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Script error"),
		]),
		"scripts/check.ts",
		false,
	],
	[
		"app scripts is excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Script error"),
		]),
		"apps/asset/scripts/check.ts",
		false,
	],
	[
		"test file is excluded",
		callExpr(staticMember(identifier("Effect"), "logError"), [
			stringLiteral("Test error"),
		]),
		"apps/asset/test/monitor.test.ts",
		false,
	],
] as const)(
	"checks requireEffectLogErrorCause for %s",
	functionalDetailTests,
	(_, call, filePath, rejected) => {
		rules.requireEffectLogErrorCause.run(
			call as unknown as Parameters<
				typeof rules.requireEffectLogErrorCause.run
			>[0],
			context(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(call);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("requireEffectLogErrorCause:");
		}
	},
);

const newExpr = (callee: object | undefined) => ({
	kind: "JS_NEW_EXPRESSION",
	callee,
});

test.each([
	[
		"new Error in backend capability",
		newExpr(identifier("Error")),
		"/repo/apps/asset/src/capabilities/sources/implementation.ts",
		true,
	],
	[
		"new Error in backend adapter",
		newExpr(identifier("Error")),
		"/repo/apps/factory/src/adapters/example.ts",
		true,
	],
	[
		"new Error in Factory capabilities package",
		newExpr(identifier("Error")),
		"packages/factory-capabilities/src/capabilities/job/implementation.ts",
		true,
	],
	[
		"new Error in Factory GitHub driven adapter package",
		newExpr(identifier("Error")),
		"/repo/packages/factory-adapter-github/src/implementation.ts",
		true,
	],
	[
		"new Error in Factory git driven adapter package",
		newExpr(identifier("Error")),
		"packages/factory-adapter-git/src/managed-rebase.ts",
		true,
	],
	[
		"Error() call without new in backend capability",
		callExpr(identifier("Error"), [stringLiteral("boom")]),
		"apps/user/src/capabilities/profile/implementation.ts",
		true,
	],
	[
		"parenthesized new (Error) in backend adapter",
		newExpr({
			kind: "JS_PARENTHESIZED_EXPRESSION",
			expression: identifier("Error"),
		}),
		"apps/gateway/src/adapters/redis/index.ts",
		true,
	],
	[
		"new globalThis.Error in backend adapter",
		newExpr(staticMember(identifier("globalThis"), "Error")),
		"apps/wallpaper/src/adapters/workflow/index.ts",
		true,
	],
	[
		"globalThis['Error']() call in backend capability",
		callExpr(computedMember(identifier("globalThis"), stringLiteral("Error")), [
			stringLiteral("boom"),
		]),
		"apps/ingestor/src/capabilities/ingestion/implementation.ts",
		true,
	],
	[
		"new Error in backend adapter under ancestor test directory",
		newExpr(identifier("Error")),
		"/home/ci/test/wallpaperdb/apps/asset/src/adapters/assets/index.ts",
		true,
	],
	[
		"new Error in backend capability (Windows path)",
		newExpr(identifier("Error")),
		"C:\\repo\\apps\\asset\\src\\capabilities\\sources\\implementation.ts",
		true,
	],
	[
		"application-owned tagged error in capability",
		newExpr(identifier("SourceFailure")),
		"apps/asset/src/capabilities/sources/implementation.ts",
		false,
	],
	[
		"Error.captureStackTrace static method call",
		callExpr(staticMember(identifier("Error"), "captureStackTrace"), []),
		"apps/asset/src/adapters/assets/index.ts",
		false,
	],
	[
		"other namespace Error property",
		newExpr(staticMember(identifier("custom"), "Error")),
		"apps/asset/src/adapters/assets/index.ts",
		false,
	],
	[
		"missing callee on new expression",
		newExpr(undefined),
		"apps/asset/src/adapters/assets/index.ts",
		false,
	],
	[
		"new Error in HTTP driving adapter",
		newExpr(identifier("Error")),
		"apps/asset/src/http/sources.ts",
		false,
	],
	[
		"new Error in composition root",
		newExpr(identifier("Error")),
		"apps/factory/src/composition/implementation.ts",
		false,
	],
	[
		"new Error in Factory platform shared adapter package",
		newExpr(identifier("Error")),
		"packages/factory-platform/src/durable.ts",
		true,
	],
	[
		"new Error in Factory platform package tests",
		newExpr(identifier("Error")),
		"packages/factory-platform/test/durable.test.ts",
		false,
	],
	[
		"new Error in frontend apps/web",
		newExpr(identifier("Error")),
		"apps/web/src/capabilities/example/handler.ts",
		false,
	],
	[
		"new Error in apps/web-e2e",
		newExpr(identifier("Error")),
		"apps/web-e2e/src/adapters/example.ts",
		false,
	],
	[
		"new Error in Factory frontend package",
		newExpr(identifier("Error")),
		"packages/factory-frontend/src/adapters/example.ts",
		false,
	],
	[
		"new Error in shared package",
		newExpr(identifier("Error")),
		"packages/connections/src/adapters/example.ts",
		false,
	],
	[
		"new Error in Factory driven adapter package test fixture",
		newExpr(identifier("Error")),
		"packages/factory-adapter-t3/test/fixtures/example.ts",
		false,
	],
	[
		"new Error in repository scripts",
		newExpr(identifier("Error")),
		"scripts/adapters/example.ts",
		false,
	],
	[
		"new Error in app scripts",
		newExpr(identifier("Error")),
		"apps/asset/scripts/adapters/example.ts",
		false,
	],
	[
		"new Error in colocated test inside adapters",
		newExpr(identifier("Error")),
		"apps/gateway/src/adapters/opensearch/documents.test.ts",
		false,
	],
	[
		"new Error in test directory",
		newExpr(identifier("Error")),
		"apps/asset/test/capabilities/sources.ts",
		false,
	],
] as const)(
	"checks noPlainError for %s",
	functionalDetailTests,
	(_, expression, filePath, rejected) => {
		rules.noPlainError.run(
			expression as unknown as Parameters<typeof rules.noPlainError.run>[0],
			context(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(expression);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("noPlainError:");
			expect(diagnostics[0].message).toContain("tagged errors");
		}
	},
);

const templateLiteral = (chunks: readonly string[], tag?: object) => ({
	kind: "JS_TEMPLATE_EXPRESSION",
	tag,
	elements: chunks.map((chunk) => ({
		kind: "JS_TEMPLATE_CHUNK_ELEMENT",
		templateChunkToken: chunk,
	})),
});
const stringLiteralType = (value: string | undefined) => ({
	kind: "TS_STRING_LITERAL_TYPE",
	literalToken: value === undefined ? undefined : JSON.stringify(value),
});

test.each([
	[
		"double-quoted about:blank in HTTP driving adapter",
		stringLiteral("about:blank"),
		"apps/asset/src/http/problem.ts",
		true,
	],
	[
		"single-quoted about:blank in shared OpenAPI schema package",
		{ kind: "JS_STRING_LITERAL_EXPRESSION", valueToken: "'about:blank'" },
		"packages/openapi/src/schemas/problem-details.schema.ts",
		true,
	],
	[
		"uppercase ABOUT:BLANK with whitespace in auth package",
		stringLiteral("  ABOUT:BLANK  "),
		"packages/auth/src/register-auth.ts",
		true,
	],
	[
		"escaped about:blank string literal",
		{ kind: "JS_STRING_LITERAL_EXPRESSION", valueToken: '"about\\x3ablank"' },
		"apps/gateway/src/http/index.ts",
		true,
	],
	[
		"untagged static template literal about:blank",
		templateLiteral(["about:blank"]),
		"apps/user/src/http/problem.ts",
		true,
	],
	[
		"TypeScript string literal type about:blank",
		stringLiteralType("about:blank"),
		"packages/factory-http-contract/src/protocol.ts",
		true,
	],
	[
		"about:blank in Factory driven adapter package",
		stringLiteral("about:blank"),
		"/repo/packages/factory-adapter-github/src/http.ts",
		true,
	],
	[
		"Windows path in backend HTTP adapter",
		stringLiteral("about:blank"),
		"C:\\repo\\apps\\asset\\src\\http\\problem.ts",
		true,
	],
	[
		"explicit WallpaperDB problem type URI",
		stringLiteral(
			"https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/not-found.md",
		),
		"apps/asset/src/http/problem.ts",
		false,
	],
	[
		"explanatory prose mentioning about:blank",
		stringLiteral("Do not default Problem Details type to about:blank."),
		"apps/asset/src/http/problem.ts",
		false,
	],
	[
		"tagged template literal with about:blank chunk",
		templateLiteral(["about:blank"], identifier("raw")),
		"apps/asset/src/http/problem.ts",
		false,
	],
	[
		"interpolated template literal",
		{
			kind: "JS_TEMPLATE_EXPRESSION",
			elements: [
				{ kind: "JS_TEMPLATE_CHUNK_ELEMENT", templateChunkToken: "about:" },
				{ kind: "JS_TEMPLATE_ELEMENT", expression: identifier("target") },
			],
		},
		"apps/asset/src/http/problem.ts",
		false,
	],
	[
		"missing string token",
		{ kind: "JS_STRING_LITERAL_EXPRESSION", valueToken: undefined },
		"apps/asset/src/http/problem.ts",
		false,
	],
	[
		"missing literal type token",
		stringLiteralType(undefined),
		"apps/asset/src/http/problem.ts",
		false,
	],
	[
		"browser frontend apps/web is excluded",
		stringLiteral("about:blank"),
		"apps/web/src/components/preview.tsx",
		false,
	],
	[
		"browser apps/web-e2e is excluded",
		stringLiteral("about:blank"),
		"apps/web-e2e/src/verify-environment.ts",
		false,
	],
	[
		"browser Factory frontend package is excluded",
		stringLiteral("about:blank"),
		"packages/factory-frontend/src/App.tsx",
		false,
	],
	[
		"Factory test fixtures package source is excluded",
		stringLiteral("about:blank"),
		"/repo/packages/factory-test-fixtures/src/protocol.ts",
		false,
	],
	[
		"checkout below an ancestor apps/web directory is still checked",
		stringLiteral("about:blank"),
		"/home/dev/apps/web/wallpaperdb/apps/asset/src/http/problem.ts",
		true,
	],
	[
		"checkout below an ancestor Factory frontend directory is still checked",
		stringLiteral("about:blank"),
		"/srv/packages/factory-frontend/repo/packages/openapi/src/problem.ts",
		true,
	],
	[
		"root-level repository file outside workspaces",
		stringLiteral("about:blank"),
		"/repo/scripts/problem.ts",
		true,
	],
	[
		"vendored crap-typescript-core non-source file",
		stringLiteral("about:blank"),
		"/repo/packages/crap-typescript-core/scripts/example.ts",
		true,
	],
	[
		"vendored crap-typescript-core source is excluded",
		stringLiteral("about:blank"),
		"/repo/packages/crap-typescript-core/src/utils.ts",
		false,
	],
	[
		"vendored istanbul-lib-coverage source is excluded",
		stringLiteral("about:blank"),
		"C:\\repo\\packages\\istanbul-lib-coverage\\src\\coverage.ts",
		false,
	],
] as const)(
	"checks noAboutBlankProblemType for %s",
	functionalDetailTests,
	(_, node, filePath, rejected) => {
		rules.noAboutBlankProblemType.run(
			node as unknown as Parameters<
				typeof rules.noAboutBlankProblemType.run
			>[0],
			context(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(node);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("noAboutBlankProblemType:");
			expect(diagnostics[0].message).toContain("problem-type URI");
		}
	},
);

function semanticContext(
	filePath: string,
	bindings: ReadonlyMap<object, object> = new Map(),
) {
	return {
		filePath,
		model: {
			binding(reference: object) {
				const syntax = bindings.get(reference);
				return syntax ? { syntax: () => syntax } : undefined;
			},
		},
	} as unknown as Parameters<typeof rules.noTestSetTimeout.run>[1];
}

function namedImportBinding(
	localName: string,
	importedName: string | undefined,
	source: string,
) {
	const clause = {
		kind: "JS_IMPORT_NAMED_CLAUSE",
		source: { kind: "JS_MODULE_SOURCE", valueToken: JSON.stringify(source) },
	};
	const specifiers = { kind: "JS_NAMED_IMPORT_SPECIFIERS", parent: clause };
	const list = { kind: "JS_NAMED_IMPORT_SPECIFIER_LIST", parent: specifiers };
	const specifier =
		importedName === undefined
			? { kind: "JS_SHORTHAND_NAMED_IMPORT_SPECIFIER", parent: list }
			: {
					kind: "JS_NAMED_IMPORT_SPECIFIER",
					name: { kind: "JS_LITERAL_EXPORT_NAME", value: importedName },
					parent: list,
				};
	return {
		kind: "JS_IDENTIFIER_BINDING",
		nameToken: localName,
		parent: specifier,
	};
}

function defaultOrNamespaceImportBinding(
	localName: string,
	specifierKind:
		| "JS_DEFAULT_IMPORT_SPECIFIER"
		| "JS_NAMESPACE_IMPORT_SPECIFIER",
	clauseKind: "JS_IMPORT_DEFAULT_CLAUSE" | "JS_IMPORT_NAMESPACE_CLAUSE",
	source: string,
) {
	const clause = {
		kind: clauseKind,
		source: { kind: "JS_MODULE_SOURCE", valueToken: JSON.stringify(source) },
	};
	const specifier = { kind: specifierKind, parent: clause };
	return {
		kind: "JS_IDENTIFIER_BINDING",
		nameToken: localName,
		parent: specifier,
	};
}

function variableAliasBinding(localName: string, expression: object) {
	const declarator = {
		kind: "JS_VARIABLE_DECLARATOR",
		initializer: { kind: "JS_INITIALIZER_CLAUSE", expression },
	};
	return {
		kind: "JS_IDENTIFIER_BINDING",
		nameToken: localName,
		parent: declarator,
	};
}

function destructuredBinding(
	localName: string,
	propertyName: string | undefined,
	expression: object,
) {
	const declarator = {
		kind: "JS_VARIABLE_DECLARATOR",
		initializer: { kind: "JS_INITIALIZER_CLAUSE", expression },
	};
	const pattern = { kind: "JS_OBJECT_BINDING_PATTERN", parent: declarator };
	const list = {
		kind: "JS_OBJECT_BINDING_PATTERN_PROPERTY_LIST",
		parent: pattern,
	};
	const member =
		propertyName === undefined
			? { kind: "JS_OBJECT_BINDING_PATTERN_SHORTHAND_PROPERTY", parent: list }
			: {
					kind: "JS_OBJECT_BINDING_PATTERN_PROPERTY",
					member: { kind: "JS_LITERAL_MEMBER_NAME", value: propertyName },
					parent: list,
				};
	return {
		kind: "JS_IDENTIFIER_BINDING",
		nameToken: localName,
		parent: member,
	};
}

const awaitedImportExpr = (source: string) => ({
	kind: "JS_AWAIT_EXPRESSION",
	argument: {
		kind: "JS_IMPORT_CALL_EXPRESSION",
		arguments: {
			kind: "JS_CALL_ARGUMENTS",
			args: [stringLiteral(source)],
		},
	},
});

const requireExpr = (source: string) =>
	callExpr(identifier("require"), [stringLiteral(source)]);

test.each([
	[
		"global setTimeout call",
		() => ({
			call: callExpr(identifier("setTimeout"), []),
			bindings: new Map(),
		}),
		true,
	],
	[
		"parenthesized global setTimeout call",
		() => ({
			call: callExpr(parens(identifier("setTimeout")), []),
			bindings: new Map(),
		}),
		true,
	],
	[
		"globalThis.setTimeout call",
		() => ({
			call: callExpr(staticMember(identifier("globalThis"), "setTimeout"), []),
			bindings: new Map(),
		}),
		true,
	],
	[
		"window.setTimeout call",
		() => ({
			call: callExpr(staticMember(identifier("window"), "setTimeout"), []),
			bindings: new Map(),
		}),
		true,
	],
	[
		"global.setTimeout call",
		() => ({
			call: callExpr(staticMember(identifier("global"), "setTimeout"), []),
			bindings: new Map(),
		}),
		true,
	],
	[
		"self['setTimeout'] computed call",
		() => ({
			call: callExpr(
				computedMember(identifier("self"), stringLiteral("setTimeout")),
				[],
			),
			bindings: new Map(),
		}),
		true,
	],
	[
		"shorthand import setTimeout from node:timers/promises",
		() => {
			const callee = identifier("setTimeout");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						namedImportBinding("setTimeout", undefined, "node:timers/promises"),
					],
				]),
			};
		},
		true,
	],
	[
		"aliased import setTimeout as delay from timers/promises",
		() => {
			const callee = identifier("delay");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						namedImportBinding("delay", "setTimeout", "timers/promises"),
					],
				]),
			};
		},
		true,
	],
	[
		"quoted aliased import 'setTimeout' as delay from node:timers",
		() => {
			const callee = identifier("delay");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						namedImportBinding("delay", '"setTimeout"', "node:timers"),
					],
				]),
			};
		},
		true,
	],
	[
		"default import promiseTimers.setTimeout from node:timers/promises",
		() => {
			const host = identifier("promiseTimers");
			return {
				call: callExpr(staticMember(host, "setTimeout"), []),
				bindings: new Map([
					[
						host.name,
						defaultOrNamespaceImportBinding(
							"promiseTimers",
							"JS_DEFAULT_IMPORT_SPECIFIER",
							"JS_IMPORT_DEFAULT_CLAUSE",
							"node:timers/promises",
						),
					],
				]),
			};
		},
		true,
	],
	[
		"namespace import timers.setTimeout from timers",
		() => {
			const host = identifier("timers");
			return {
				call: callExpr(staticMember(host, "setTimeout"), []),
				bindings: new Map([
					[
						host.name,
						defaultOrNamespaceImportBinding(
							"timers",
							"JS_NAMESPACE_IMPORT_SPECIFIER",
							"JS_IMPORT_NAMESPACE_CLAUSE",
							"timers",
						),
					],
				]),
			};
		},
		true,
	],
	[
		"direct awaited dynamic import (await import('node:timers/promises')).setTimeout",
		() => ({
			call: callExpr(
				staticMember(awaitedImportExpr("node:timers/promises"), "setTimeout"),
				[],
			),
			bindings: new Map(),
		}),
		true,
	],
	[
		"direct require('timers/promises').setTimeout",
		() => ({
			call: callExpr(
				staticMember(requireExpr("timers/promises"), "setTimeout"),
				[],
			),
			bindings: new Map(),
		}),
		true,
	],
	[
		"destructured shorthand from awaited import('node:timers/promises')",
		() => {
			const callee = identifier("setTimeout");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						destructuredBinding(
							"setTimeout",
							undefined,
							awaitedImportExpr("node:timers/promises"),
						),
					],
				]),
			};
		},
		true,
	],
	[
		"destructured alias from awaited import('node:timers/promises')",
		() => {
			const callee = identifier("delay");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						destructuredBinding(
							"delay",
							"setTimeout",
							awaitedImportExpr("node:timers/promises"),
						),
					],
				]),
			};
		},
		true,
	],
	[
		"variable alias const nativeTimeout = globalThis.setTimeout",
		() => {
			const callee = identifier("nativeTimeout");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						variableAliasBinding(
							"nativeTimeout",
							staticMember(identifier("globalThis"), "setTimeout"),
						),
					],
				]),
			};
		},
		true,
	],
	[
		"variable alias const timers = await import('node:timers/promises'); timers.setTimeout()",
		() => {
			const host = identifier("timers");
			return {
				call: callExpr(staticMember(host, "setTimeout"), []),
				bindings: new Map([
					[
						host.name,
						variableAliasBinding(
							"timers",
							awaitedImportExpr("node:timers/promises"),
						),
					],
				]),
			};
		},
		true,
	],
	[
		"self-referential variable alias terminates safely",
		() => {
			const callee = identifier("loop");
			const alias = variableAliasBinding("loop", callee);
			return {
				call: callExpr(callee, []),
				bindings: new Map([[callee.name, alias]]),
			};
		},
		false,
	],
	[
		"socket.setTimeout is permitted",
		() => ({
			call: callExpr(staticMember(identifier("socket"), "setTimeout"), []),
			bindings: new Map(),
		}),
		false,
	],
	[
		"test.setTimeout is permitted",
		() => ({
			call: callExpr(staticMember(identifier("test"), "setTimeout"), []),
			bindings: new Map(),
		}),
		false,
	],
	[
		"fake.setTimeout is permitted",
		() => ({
			call: callExpr(staticMember(identifier("fake"), "setTimeout"), []),
			bindings: new Map(),
		}),
		false,
	],
	[
		"import setImmediate from node:timers/promises is permitted",
		() => {
			const callee = identifier("setImmediate");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						namedImportBinding(
							"setImmediate",
							undefined,
							"node:timers/promises",
						),
					],
				]),
			};
		},
		false,
	],
	[
		"import setTimeout from non-timer module is permitted",
		() => {
			const callee = identifier("setTimeout");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						namedImportBinding("setTimeout", undefined, "./custom-helper.ts"),
					],
				]),
			};
		},
		false,
	],
	[
		"local helper named setTimeout is permitted",
		() => {
			const callee = identifier("setTimeout");
			return {
				call: callExpr(callee, []),
				bindings: new Map([
					[
						callee.name,
						{ kind: "JS_IDENTIFIER_BINDING", nameToken: "setTimeout" },
					],
				]),
			};
		},
		false,
	],
	[
		"vi.waitFor call is permitted",
		() => ({
			call: callExpr(staticMember(identifier("vi"), "waitFor"), []),
			bindings: new Map(),
		}),
		false,
	],
	[
		"require with spread argument is ignored",
		() => ({
			call: callExpr(
				staticMember(
					callExpr(identifier("require"), [{ kind: "JS_SPREAD" }]),
					"setTimeout",
				),
				[],
			),
			bindings: new Map(),
		}),
		false,
	],
	[
		"require with dynamic identifier argument is ignored",
		() => ({
			call: callExpr(
				staticMember(
					callExpr(identifier("require"), [identifier("specifier")]),
					"setTimeout",
				),
				[],
			),
			bindings: new Map(),
		}),
		false,
	],
	[
		"missing callee is ignored",
		() => ({ call: callExpr(undefined, []), bindings: new Map() }),
		false,
	],
] as const)(
	"checks noTestSetTimeout for %s",
	functionalDetailTests,
	(_, setup, rejected) => {
		const { call, bindings } = setup();
		rules.noTestSetTimeout.run(
			call as unknown as Parameters<typeof rules.noTestSetTimeout.run>[0],
			semanticContext("apps/asset/test/example.test.ts", bindings),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
		if (rejected) {
			expect(diagnostics[0].node).toBe(call);
			expect(diagnostics[0].severity).toBe("error");
			expect(diagnostics[0].message).toContain("noTestSetTimeout:");
			expect(diagnostics[0].message).toContain(
				"biome-ignore lint/plugin/noTestSetTimeout:",
			);
		}
	},
);

test.each([
	["backend app test file", "apps/asset/test/http.test.ts", true],
	["backend app test helper", "/repo/apps/user/test/helpers/fixture.ts", true],
	["colocated spec file", "apps/web/src/example.spec.tsx", true],
	["E2E specs directory", "apps/web-e2e/specs/upload.ts", true],
	["module test file", "scripts/example.test.mts", true],
	[
		"Factory test fixtures package source",
		"/repo/packages/factory-test-fixtures/src/protocol.ts",
		true,
	],
	[
		"Windows path in Factory test fixtures package source",
		"C:\\repo\\packages\\factory-test-fixtures\\src\\setup.ts",
		true,
	],
	["root-level test helper directory", "/repo/test/helpers/tags.ts", true],
	[
		"test file in a checkout below an ancestor tests directory",
		"/home/dev/tests/wallpaperdb/apps/asset/test/http.test.ts",
		true,
	],
	["backend production source", "apps/asset/src/http/index.ts", false],
	[
		"production source in a checkout below an ancestor test directory",
		"/home/dev/test/wallpaperdb/apps/asset/src/timer.ts",
		false,
	],
	[
		"Factory adapter source in a checkout below an ancestor specs directory",
		"C:\\specs\\wallpaperdb\\packages\\factory-adapter-t3\\src\\runtime.ts",
		false,
	],
	[
		"experiment workspace source in a checkout below an ancestor test directory",
		"/home/dev/test/wallpaperdb/experiments/probe/src/timer.ts",
		false,
	],
	[
		"experiment workspace test file",
		"/repo/experiments/probe/test/timer.test.ts",
		true,
	],
	[
		"production source in a checkout below an ancestor test-fixtures package",
		"/srv/packages/factory-test-fixtures/repo/apps/asset/src/timer.ts",
		false,
	],
	[
		"Factory driven adapter package source",
		"/repo/packages/factory-adapter-t3/src/runtime.ts",
		false,
	],
	[
		"shared test utilities package source",
		"packages/test-utils/src/wait.ts",
		false,
	],
	["repository script", "scripts/example.ts", false],
] as const)(
	"scopes noTestSetTimeout to test code: %s",
	functionalDetailTests,
	(_, filePath, rejected) => {
		const call = callExpr(identifier("setTimeout"), []);
		rules.noTestSetTimeout.run(
			call as unknown as Parameters<typeof rules.noTestSetTimeout.run>[0],
			semanticContext(filePath),
		);
		expect(diagnostics).toHaveLength(Number(rejected));
	},
);
