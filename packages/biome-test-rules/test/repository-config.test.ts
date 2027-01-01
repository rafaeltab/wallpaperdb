import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { commandTests } from "./helpers/tags.ts";
import {
	type Diagnostic,
	lintRepository,
	type RepositoryLint,
	repository,
} from "./lint.ts";

// One line per boundary rule, so a single fixture shows which rules the
// repository configuration enforces at its path.
const probeLines = [
	"export function probe(",
	"  value: string | undefined,",
	"  input: unknown,",
	"  Effect: { runPromise: (x: unknown) => unknown; logError: (...a: unknown[]) => unknown },",
	"  eff: unknown,",
	"  pool: { connect: () => unknown },",
	"  pg: { Pool: new () => unknown },",
	") {",
	"  const size = value!.length;",
	"  const key = process.env.API_KEY;",
	"  const parsed = input as { id: string };",
	"  const run = Effect.runPromise(eff);",
	'  const logged = Effect.logError("Provider unavailable");',
	"  const pause = new Promise((resolve) => setTimeout(resolve, 50));",
	'  const type = "about:blank";',
	"  const checkout = pool.connect();",
	"  const testPool = new pg.Pool();",
	'  if (size) throw new Error("boom");',
	"  return { key, parsed, run, logged, pause, type, checkout, testPool };",
	"}",
	"",
];
const probe = probeLines.join("\n");

const rules = {
	noNonNullAssertion: { native: true, marker: "value!" },
	noProcessEnv: { native: true, marker: "process.env" },
	noTypeAssertion: { native: false, marker: "input as" },
	noEffectRuntimeExecution: { native: false, marker: "Effect.runPromise" },
	requireEffectLogErrorCause: { native: false, marker: "Effect.logError" },
	noTestSetTimeout: { native: false, marker: "setTimeout(" },
	noAboutBlankProblemType: { native: false, marker: '"about:blank"' },
	noPlainError: { native: false, marker: "new Error" },
	noRawPostgresPool: { native: false, marker: "pool.connect()" },
	noRawTestPool: { native: false, marker: "new pg.Pool()" },
} as const;
type Rule = keyof typeof rules;

function probeLocation(rule: Rule) {
	const line = probeLines.findIndex((text) =>
		text.includes(rules[rule].marker),
	);
	return {
		line: line + 1,
		column: probeLines[line].indexOf(rules[rule].marker) + 1,
	};
}

function ruleDiagnostics(diagnostics: readonly Diagnostic[], rule: Rule) {
	return diagnostics.filter((diagnostic) =>
		rules[rule].native
			? diagnostic.category === `lint/style/${rule}`
			: diagnostic.category === "plugin" &&
				diagnostic.message.startsWith(`${rule}:`),
	);
}

type Scope = readonly (readonly [string, string, string])[];

const enforced: Record<Rule, Scope> = {
	noNonNullAssertion: [
		[
			"backend capability source",
			"apps/asset",
			"src/capabilities/example/handler.ts",
		],
		["react-muuri source", "packages/react-muuri", "src/example.ts"],
		["composition root", "apps/factory", "src/composition/example.ts"],
		["factory v2 demo entry point", "apps/factory", "src/http/v2/demo.ts"],
		["web-e2e verify entry point", "apps/web-e2e", "src/verify-environment.ts"],
		["config env parser", "packages/config", "src/utils/env-parser.ts"],
		[
			"factory-test-fixtures source",
			"packages/factory-test-fixtures",
			"src/example.ts",
		],
		["repository script", "scripts", "example.ts"],
	],
	noProcessEnv: [
		[
			"backend capability source",
			"apps/asset",
			"src/capabilities/example/handler.ts",
		],
		[
			"factory GitHub adapter source",
			"packages/factory-adapter-github",
			"src/example.ts",
		],
		["shared connections source", "packages/connections", "src/example.ts"],
		[
			"config schema module outside env-parser",
			"packages/config",
			"src/schemas/example.ts",
		],
		["web frontend TSX entry point", "apps/web", "src/main.tsx"],
		[
			"factory frontend TSX entry point",
			"packages/factory-frontend",
			"src/main.tsx",
		],
		["nested src/scripts source", "apps/asset", "src/scripts/sneaky.ts"],
		[
			"capability *.config.ts file",
			"apps/asset",
			"src/capabilities/example/policy.config.ts",
		],
		[
			"non-CLI coverage-tools module",
			"packages/coverage-tools",
			"src/other.mts",
		],
	],
	noTypeAssertion: [
		[
			"backend capability source",
			"apps/asset",
			"src/capabilities/example/handler.ts",
		],
		["composition root", "apps/factory", "src/composition/example.ts"],
		["frontend TSX component", "apps/web", "src/components/example.tsx"],
		[
			"factory frontend TSX component",
			"packages/factory-frontend",
			"src/canvas/example.tsx",
		],
		["shared connections source", "packages/connections", "src/example.ts"],
		["factory platform source", "packages/factory-platform", "src/example.ts"],
		["repository script", "scripts", "example.ts"],
	],
	noEffectRuntimeExecution: [
		["backend capability", "apps/asset", "src/capabilities/example/handler.ts"],
		["backend driven adapter", "apps/asset", "src/adapters/example/store.ts"],
		[
			"Factory capabilities package",
			"packages/factory-capabilities",
			"src/capabilities/job/example.ts",
		],
		[
			"Factory GitHub driven adapter package",
			"packages/factory-adapter-github",
			"src/example.ts",
		],
		[
			"Factory platform shared adapter package",
			"packages/factory-platform",
			"src/example.ts",
		],
		[
			"Factory T3 driven adapter package",
			"packages/factory-adapter-t3",
			"src/example.ts",
		],
	],
	requireEffectLogErrorCause: [
		["driven adapter", "apps/asset", "src/adapters/authors/example.ts"],
		["capability", "apps/asset", "src/capabilities/sources/example.ts"],
		["composition root", "apps/gateway", "src/bootstrap.ts"],
		[
			"Factory store driven adapter package",
			"packages/factory-adapter-store",
			"src/example.ts",
		],
		["Factory platform package", "packages/factory-platform", "src/example.ts"],
	],
	noPlainError: [
		["backend capability", "apps/asset", "src/capabilities/sources/example.ts"],
		["backend adapter", "apps/gateway", "src/adapters/opensearch/example.ts"],
		[
			"second backend capability",
			"apps/asset",
			"src/capabilities/profile/example.ts",
		],
		["backend app adapter", "apps/factory", "src/adapters/example.ts"],
		[
			"Factory capabilities package",
			"packages/factory-capabilities",
			"src/capabilities/job/example.ts",
		],
		[
			"Factory GitHub driven adapter package",
			"packages/factory-adapter-github",
			"src/example.ts",
		],
		[
			"Factory store driven adapter package",
			"packages/factory-adapter-store",
			"src/example.ts",
		],
		[
			"Factory git driven adapter package",
			"packages/factory-adapter-git",
			"src/example.ts",
		],
		[
			"Factory T3 driven adapter package",
			"packages/factory-adapter-t3",
			"src/example.ts",
		],
		[
			"Factory platform shared adapter package",
			"packages/factory-platform",
			"src/example.ts",
		],
	],
	noAboutBlankProblemType: [
		["backend HTTP error response", "apps/asset", "src/http/problem.ts"],
		["gateway HTTP adapter", "apps/gateway", "src/http/index.ts"],
		[
			"Factory HTTP contract package",
			"packages/factory-http-contract",
			"src/problem.ts",
		],
		[
			"Factory platform package",
			"packages/factory-platform",
			"src/http/problem.ts",
		],
		[
			"Factory GitHub driven adapter package",
			"packages/factory-adapter-github",
			"src/problem.ts",
		],
		[
			"shared OpenAPI schema package",
			"packages/openapi",
			"src/schemas/example.ts",
		],
		["shared auth package", "packages/auth", "src/example.ts"],
	],
	noTestSetTimeout: [
		["backend app unit test", "apps/asset", "test/example.test.ts"],
		["test helper", "apps/asset", "test/helpers/fixture.ts"],
		["colocated frontend spec", "apps/web", "src/example.spec.tsx"],
		["E2E spec", "apps/web-e2e", "specs/example.spec.ts"],
		[
			"Factory test fixtures package source",
			"packages/factory-test-fixtures",
			"src/protocol.ts",
		],
		[
			"Factory driven adapter package test",
			"packages/factory-adapter-t3",
			"test/example.test.ts",
		],
		[
			"Factory platform package test",
			"packages/factory-platform",
			"test/example.test.ts",
		],
		["shared config package test", "packages/config", "test/example.test.ts"],
		[
			"shared telemetry package test",
			"packages/telemetry",
			"test/example.test.ts",
		],
		[
			"shared Vitest config package test",
			"packages/vitest-config",
			"test/example.test.ts",
		],
		["repository script test", "scripts", "example.test.ts"],
		...(
			[
				["apps/web", "test"],
				["packages/crap-typescript-core", "test"],
				["packages/test-utils", "tests"],
				["packages/testcontainers", "test"],
				["packages/url-ipv4-resolver", "test"],
			] as const
		).map(
			([workspaceDir, testDirectory]) =>
				[
					`${workspaceDir} ${testDirectory} directory despite files.includes without tests`,
					workspaceDir,
					`${testDirectory}/example.test.ts`,
				] as const,
		),
	],
	noRawPostgresPool: [
		["Asset adapter", "apps/asset", "src/adapters/example/store.ts"],
		[
			"Color extractor adapter",
			"apps/color-extractor",
			"src/adapters/measurements/example.ts",
		],
		["Factory adapter", "apps/factory", "src/adapters/example.ts"],
		["Gateway adapter", "apps/gateway", "src/adapters/example.ts"],
		["Tags adapter", "apps/tags", "src/adapters/dependencies/example.ts"],
		["User adapter", "apps/user", "src/adapters/profiles/example.ts"],
		[
			"Wallpaper adapter",
			"apps/wallpaper",
			"src/adapters/retention/example.ts",
		],
	],
	noRawTestPool: [
		["Tags test", "apps/tags", "test/example.test.ts"],
		["User test helper", "apps/user", "test/helpers/example.ts"],
		["Wallpaper test fixture", "apps/wallpaper", "test/fixtures/example.ts"],
	],
};

const exempt: Record<Rule, Scope> = {
	noNonNullAssertion: [
		["unit test file", "apps/asset", "test/example.test.ts"],
		["test helper file", "apps/asset", "test/helpers/fixture.ts"],
		["colocated spec file", "apps/asset", "src/example.spec.ts"],
		[
			"vendored crap-typescript-core source",
			"packages/crap-typescript-core",
			"src/utils.ts",
		],
	],
	noProcessEnv: [
		["app config loader", "apps/asset", "src/config.ts"],
		["config package env parser", "packages/config", "src/utils/env-parser.ts"],
		[
			"composition root directory",
			"apps/factory",
			"src/composition/example.ts",
		],
		["bootstrap composition root", "apps/asset", "src/bootstrap.ts"],
		["backend executable entry point", "apps/asset", "src/index.mts"],
		["factory executable entry point", "apps/factory", "src/main.ts"],
		["factory v2 demo entry point", "apps/factory", "src/http/v2/demo.ts"],
		["web-e2e verify entry point", "apps/web-e2e", "src/verify-environment.ts"],
		[
			"coverage-tools CLI entry point",
			"packages/coverage-tools",
			"src/crap.mts",
		],
		["root scripts workspace", "scripts", "example.ts"],
		["app scripts directory", "apps/asset", "scripts/example.ts"],
		[
			"factory-frontend scripts directory",
			"packages/factory-frontend",
			"scripts/example.ts",
		],
		["drizzle config", "apps/asset", "drizzle.config.ts"],
		["esbuild config", "apps/asset", "esbuild.config.ts"],
		["web vite config", "apps/web", "vite.config.ts"],
		[
			"factory-frontend vite config",
			"packages/factory-frontend",
			"vite.config.ts",
		],
		["playwright config", "apps/web-e2e", "playwright.config.ts"],
		["vitest config", "apps/wallpaper", "vitest.config.ts"],
		["vitest-config package", "packages/vitest-config", "src/index.ts"],
		["test-logger package", "packages/test-logger", "src/index.ts"],
		[
			"factory-test-fixtures package",
			"packages/factory-test-fixtures",
			"src/example.ts",
		],
		["test file", "apps/asset", "test/example.test.ts"],
		["test fixture helper", "apps/asset", "test/fixtures/helper.ts"],
		["colocated spec file", "apps/asset", "src/example.spec.ts"],
		[
			"vendored crap-typescript-core source",
			"packages/crap-typescript-core",
			"src/utils.ts",
		],
	],
	noTypeAssertion: [
		["unit test file", "apps/asset", "test/example.test.ts"],
		["test helper file", "apps/asset", "test/helpers/fixture.ts"],
		["colocated spec file", "apps/asset", "src/example.spec.ts"],
		["frontend TSX test file", "apps/web", "src/example.test.tsx"],
		[
			"vendored crap-typescript-core source",
			"packages/crap-typescript-core",
			"src/example.ts",
		],
	],
	noEffectRuntimeExecution: [
		["HTTP driving adapter", "apps/gateway", "src/http/example.ts"],
		["GraphQL driving adapter", "apps/gateway", "src/graphql/example.ts"],
		[
			"composition root directory",
			"apps/factory",
			"src/composition/example.ts",
		],
		["bootstrap composition root", "apps/asset", "src/bootstrap.ts"],
		["factory executable entry point", "apps/factory", "src/main.ts"],
		["config loader", "apps/gateway", "src/config.ts"],
		[
			"Factory platform package tests",
			"packages/factory-platform",
			"test/example.test.ts",
		],
		[
			"Factory HTTP contract package",
			"packages/factory-http-contract",
			"src/example.ts",
		],
		[
			"Factory test fixtures package",
			"packages/factory-test-fixtures",
			"src/example.ts",
		],
		[
			"shared library package",
			"packages/connections",
			"src/adapters/example.ts",
		],
		["frontend apps/web workspace", "apps/web", "src/capabilities/example.ts"],
		[
			"frontend apps/web-e2e workspace",
			"apps/web-e2e",
			"src/adapters/example.ts",
		],
		[
			"Factory frontend package",
			"packages/factory-frontend",
			"src/adapters/example.ts",
		],
		["repository script", "scripts", "adapters/example.ts"],
		["unit test file", "apps/asset", "test/example.test.ts"],
		[
			"Factory driven adapter package test fixture",
			"packages/factory-adapter-github",
			"test/fixtures/example.ts",
		],
		[
			"colocated adapter test file",
			"apps/gateway",
			"src/adapters/opensearch/example.test.ts",
		],
		[
			"colocated capability spec file",
			"apps/asset",
			"src/capabilities/example/handler.spec.ts",
		],
	],
	requireEffectLogErrorCause: [
		["frontend apps/web workspace", "apps/web", "src/lib/logger.ts"],
		[
			"frontend apps/web-e2e workspace",
			"apps/web-e2e",
			"src/verify-environment.ts",
		],
		["Factory frontend package", "packages/factory-frontend", "src/App.tsx"],
		[
			"Factory HTTP contract package",
			"packages/factory-http-contract",
			"src/example.ts",
		],
		[
			"Factory test fixtures package",
			"packages/factory-test-fixtures",
			"src/example.ts",
		],
		["shared library package", "packages/connections", "src/example.ts"],
		["repository script", "scripts", "example.ts"],
		["unit test file", "apps/asset", "test/example.test.ts"],
		[
			"colocated spec file",
			"apps/asset",
			"src/capabilities/example/handler.spec.ts",
		],
	],
	noPlainError: [
		["HTTP driving adapter", "apps/asset", "src/http/example.ts"],
		["GraphQL driving adapter", "apps/gateway", "src/graphql/example.ts"],
		[
			"composition root directory",
			"apps/factory",
			"src/composition/example.ts",
		],
		["factory executable entry point", "apps/factory", "src/main.ts"],
		["config loader", "apps/gateway", "src/config.ts"],
		[
			"Factory platform package tests",
			"packages/factory-platform",
			"test/example.test.ts",
		],
		[
			"Factory HTTP contract package",
			"packages/factory-http-contract",
			"src/example.ts",
		],
		[
			"Factory test fixtures package",
			"packages/factory-test-fixtures",
			"src/example.ts",
		],
		[
			"shared library package",
			"packages/connections",
			"src/adapters/example.ts",
		],
		["frontend apps/web workspace", "apps/web", "src/capabilities/example.ts"],
		[
			"frontend apps/web-e2e workspace",
			"apps/web-e2e",
			"src/adapters/example.ts",
		],
		[
			"Factory frontend package",
			"packages/factory-frontend",
			"src/adapters/example.ts",
		],
		["repository script", "scripts", "adapters/example.ts"],
		["app script", "apps/asset", "scripts/adapters/example.ts"],
		["unit test file", "apps/asset", "test/example.test.ts"],
		[
			"Factory driven adapter package test fixture",
			"packages/factory-adapter-t3",
			"test/fixtures/example.ts",
		],
		[
			"colocated adapter test file",
			"apps/gateway",
			"src/adapters/opensearch/example.test.ts",
		],
		[
			"colocated capability spec file",
			"apps/asset",
			"src/capabilities/example/handler.spec.ts",
		],
	],
	noAboutBlankProblemType: [
		[
			"frontend apps/web browser code",
			"apps/web",
			"src/components/preview.tsx",
		],
		[
			"frontend apps/web-e2e source",
			"apps/web-e2e",
			"src/verify-environment.ts",
		],
		["Factory frontend package", "packages/factory-frontend", "src/App.tsx"],
		[
			"Factory test fixtures package",
			"packages/factory-test-fixtures",
			"src/protocol.ts",
		],
		["unit test file", "apps/asset", "test/http.test.ts"],
		[
			"Factory driven adapter package test fixture",
			"packages/factory-adapter-t3",
			"test/fixtures/example.ts",
		],
		["colocated spec file", "apps/asset", "src/http/problem.spec.ts"],
		[
			"vendored crap-typescript-core source",
			"packages/crap-typescript-core",
			"src/example.ts",
		],
	],
	noTestSetTimeout: [
		[
			"backend capability source",
			"apps/asset",
			"src/capabilities/example/handler.ts",
		],
		[
			"shared connections timer implementation",
			"packages/connections",
			"src/timer/example.ts",
		],
		[
			"Factory platform package source",
			"packages/factory-platform",
			"src/example.ts",
		],
		[
			"Factory driven adapter package source",
			"packages/factory-adapter-t3",
			"src/example.ts",
		],
		["frontend component", "apps/web", "src/components/example.tsx"],
		["repository script", "scripts", "example.ts"],
	],
	noRawPostgresPool: [
		["Asset pool owner", "apps/asset", "src/adapters/database/index.ts"],
		["User pool owner", "apps/user", "src/adapters/database/index.ts"],
		[
			"Wallpaper pool owner",
			"apps/wallpaper",
			"src/adapters/database/index.ts",
		],
		["Asset test", "apps/asset", "test/example.test.ts"],
		[
			"colocated adapter test file",
			"apps/gateway",
			"src/adapters/opensearch/example.test.ts",
		],
		[
			"backend capability source",
			"apps/asset",
			"src/capabilities/example/handler.ts",
		],
		["HTTP driving adapter", "apps/asset", "src/http/example.ts"],
	],
	noRawTestPool: [
		["User source", "apps/user", "src/adapters/database/example.ts"],
		["Wallpaper script", "apps/wallpaper", "scripts/example.ts"],
		["another service's test", "apps/asset", "test/example.test.ts"],
	],
};

// Vendored source and generated Drizzle metadata that Biome never checks.
const excluded = [
	"packages/istanbul-lib-coverage/src/example.ts",
	"apps/asset/drizzle/meta/0000_snapshot.json",
	"packages/factory-platform/drizzle/meta/_journal.json",
];

const cases = (Object.keys(rules) as Rule[]).flatMap((rule) => [
	...enforced[rule].map(
		([label, workspaceDir, relativePath]) =>
			[rule, true, label, workspaceDir, relativePath] as const,
	),
	...exempt[rule].map(
		([label, workspaceDir, relativePath]) =>
			[rule, false, label, workspaceDir, relativePath] as const,
	),
]);
const included = [
	...new Set(
		cases.map(([, , , workspaceDir, relativePath]) =>
			join(workspaceDir, relativePath),
		),
	),
];

let cached: RepositoryLint | undefined;
function repositoryLint() {
	cached ??= lintRepository(
		Object.fromEntries([...included, ...excluded].map((path) => [path, probe])),
	);
	return cached;
}

test(
	"lints every included fixture once and skips excluded files",
	commandTests,
	() => {
		const result = repositoryLint();
		expect(result.checked).toBe(included.length);
		for (const path of excluded)
			expect(result.diagnostics.get(path), path).toStrictEqual([]);
	},
);

test.each(cases)(
	"%s enforced=%s in %s",
	commandTests,
	(rule, isEnforced, _, workspaceDir, relativePath) => {
		expect(existsSync(join(repository, workspaceDir)), workspaceDir).toBe(true);
		const path = join(workspaceDir, relativePath);
		const matches = ruleDiagnostics(
			repositoryLint().diagnostics.get(path) ?? [],
			rule,
		);
		if (!isEnforced) {
			expect(matches).toStrictEqual([]);
			return;
		}
		expect(matches).toHaveLength(1);
		expect(matches[0].location?.start).toEqual(probeLocation(rule));
	},
);
