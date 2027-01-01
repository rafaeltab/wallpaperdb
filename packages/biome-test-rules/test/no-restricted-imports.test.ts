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

const probe = [
	'import { getEnv } from "@wallpaperdb/config";',
	'export const apiKey = getEnv("API_KEY");',
	"",
].join("\n");

function restrictedDiagnostics(diagnostics: readonly Diagnostic[]) {
	return diagnostics.filter(
		(diagnostic) => diagnostic.category === "lint/style/noRestrictedImports",
	);
}

type Scope = readonly (readonly [string, string, string])[];

const enforced: Scope = [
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
		"config schema module outside utils barrel",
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
	["non-CLI coverage-tools module", "packages/coverage-tools", "src/other.mts"],
];

const exempt: Scope = [
	["app config loader", "apps/asset", "src/config.ts"],
	["app config directory", "apps/asset", "src/config/example.ts"],
	["config package utils barrel", "packages/config", "src/utils/index.ts"],
	["composition root directory", "apps/factory", "src/composition/example.ts"],
	["bootstrap composition root", "apps/asset", "src/bootstrap.ts"],
	["backend executable entry point", "apps/asset", "src/index.mts"],
	["factory executable entry point", "apps/factory", "src/main.ts"],
	["factory v2 demo entry point", "apps/factory", "src/http/v2/demo.ts"],
	["web-e2e verify entry point", "apps/web-e2e", "src/verify-environment.ts"],
	[
		"github-tester capture entry point",
		"packages/github-tester",
		"src/capture/main.ts",
	],
	["limit-file-size CLI entry point", "packages/limit-file-size", "bin/cli.ts"],
	["coverage-tools CLI entry point", "packages/coverage-tools", "src/crap.mts"],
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
];

const importPatternFixtures: Readonly<Record<string, string>> = {
	"apps/asset/src/capabilities/example/ban-getenv.ts":
		'import { getEnv } from "@wallpaperdb/config";\nexport const v = getEnv("A");\n',
	"apps/asset/src/capabilities/example/ban-requireenv.ts":
		'import { requireEnv } from "@wallpaperdb/config";\nexport const v = requireEnv("A");\n',
	"apps/asset/src/capabilities/example/allow-other-config.ts":
		'import { loadConfig } from "@wallpaperdb/config";\nexport const v = loadConfig;\n',
	"apps/asset/src/capabilities/example/ban-env-parser-rel.ts":
		'import { getEnv } from "../../../../packages/config/src/utils/env-parser.ts";\nexport const v = getEnv("A");\n',
	"apps/asset/src/capabilities/example/ban-env-parser-js.ts":
		'import { requireEnv } from "./utils/env-parser.js";\nexport const v = requireEnv("A");\n',
	"apps/asset/src/capabilities/example/ban-env-parser-bare.ts":
		'import { getEnv } from "@wallpaperdb/config/src/utils/env-parser";\nexport const v = getEnv("A");\n',
	"apps/asset/src/capabilities/example/allow-env-parser-pure.ts":
		'import { parseIntEnv } from "./utils/env-parser.js";\nexport const v = parseIntEnv("1");\n',
};

const cases = [
	...enforced.map(
		([label, workspaceDir, relativePath]) =>
			[true, label, workspaceDir, relativePath] as const,
	),
	...exempt.map(
		([label, workspaceDir, relativePath]) =>
			[false, label, workspaceDir, relativePath] as const,
	),
];

const included = [
	...new Set(
		cases.map(([, , workspaceDir, relativePath]) =>
			join(workspaceDir, relativePath),
		),
	),
];

let cached: RepositoryLint | undefined;
function repositoryLint() {
	cached ??= lintRepository({
		...Object.fromEntries(included.map((path) => [path, probe])),
		...importPatternFixtures,
	});
	return cached;
}

test.each(cases)(
	"noRestrictedImports enforced=%s in %s",
	commandTests,
	(isEnforced, _, workspaceDir, relativePath) => {
		expect(existsSync(join(repository, workspaceDir)), workspaceDir).toBe(true);
		const path = join(workspaceDir, relativePath);
		const matches = restrictedDiagnostics(
			repositoryLint().diagnostics.get(path) ?? [],
		);
		if (!isEnforced) {
			expect(matches).toStrictEqual([]);
			return;
		}
		expect(matches).toHaveLength(1);
		expect(matches[0].location?.start).toEqual({ line: 1, column: 10 });
	},
);

test(
	"noRestrictedImports blocks getEnv and requireEnv from @wallpaperdb/config and env-parser paths while allowing other exports",
	commandTests,
	() => {
		const result = repositoryLint();
		const restricted = (path: string) =>
			restrictedDiagnostics(result.diagnostics.get(path) ?? []);

		expect(
			restricted("apps/asset/src/capabilities/example/ban-getenv.ts"),
		).toHaveLength(1);
		expect(
			restricted("apps/asset/src/capabilities/example/ban-requireenv.ts"),
		).toHaveLength(1);
		expect(
			restricted("apps/asset/src/capabilities/example/allow-other-config.ts"),
		).toStrictEqual([]);
		expect(
			restricted("apps/asset/src/capabilities/example/ban-env-parser-rel.ts"),
		).toHaveLength(1);
		expect(
			restricted("apps/asset/src/capabilities/example/ban-env-parser-js.ts"),
		).toHaveLength(1);
		expect(
			restricted("apps/asset/src/capabilities/example/ban-env-parser-bare.ts"),
		).toHaveLength(1);
		expect(
			restricted(
				"apps/asset/src/capabilities/example/allow-env-parser-pure.ts",
			),
		).toStrictEqual([]);
	},
);
