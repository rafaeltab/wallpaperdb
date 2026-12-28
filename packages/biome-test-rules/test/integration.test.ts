import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, test } from "vitest";
import { fileURLToPath } from "node:url";
import { commandTests } from "./helpers/tags.ts";
import { biomeCommand } from "./lint.ts";

const require = createRequire(import.meta.url);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const vitestBin = join(
	dirname(require.resolve("vitest/package.json")),
	"vitest.mjs",
);

function createScopedBiomeFixture(
	rootBiomeConfig: Record<string, unknown> = {},
) {
	const directory = mkdtempSync(join(tmpdir(), "biome-scoped-fixture-"));
	mkdirSync(join(directory, "rules"), { recursive: true });
	copyFileSync(
		join(packageRoot, "test-correctness.json"),
		join(directory, "rules/test-correctness.json"),
	);
	symlinkSync(join(packageRoot, "src"), join(directory, "rules/src"));
	symlinkSync(
		join(packageRoot, "node_modules"),
		join(directory, "node_modules"),
	);
	const baseConfig: Record<string, unknown> = {
		extends: ["./rules/test-correctness.json"],
		files: {
			ignoreUnknown: true,
			includes: [
				"**/*.{js,mjs,cjs,ts,mts,cts,tsx,json,jsonc}",
				"!!rules",
				"!!**/node_modules",
			],
		},
		linter: {
			rules: {
				preset: "recommended",
			},
		},
		...rootBiomeConfig,
	};
	writeFileSync(join(directory, "biome.json"), JSON.stringify(baseConfig));
	return directory;
}

function writeNestedWorkspaceConfig(directory: string, relativeDir: string) {
	const workspaceDir = join(directory, relativeDir);
	mkdirSync(workspaceDir, { recursive: true });
	writeFileSync(
		join(workspaceDir, "biome.json"),
		JSON.stringify({
			root: false,
			extends: "//",
			linter: { rules: { preset: "recommended" } },
		}),
	);
	return workspaceDir;
}

function runBiomeLint(cwd: string, targets: string[] = ["."]) {
	const result = spawnSync(
		biomeCommand.command,
		[
			...biomeCommand.prefixArgs,
			"lint",
			"--error-on-warnings",
			"--max-diagnostics=200",
			...targets,
		],
		{
			cwd,
			encoding: "utf8",
			timeout: 30_000,
		},
	);
	expect(result.error).toBe(undefined);
	return { status: result.status, output: result.stdout + result.stderr };
}

test.each(["turbo.json", "turbo.jsonc"])(
	"root lint reports workspace task definitions in %s",
	commandTests,
	(file) => {
		const directory = createScopedBiomeFixture({
			plugins: [
				{
					path: "./rules/src/turbo-task-ownership.grit",
					includes: ["turbo.json", "turbo.jsonc"],
				},
			],
			overrides: [
				{
					includes: ["turbo.json", "turbo.jsonc"],
					json: {
						parser: { allowComments: true, allowTrailingCommas: true },
					},
				},
			],
		});
		try {
			const path = join(directory, file);
			const config: { tasks: Record<string, Record<string, unknown>> } = {
				tasks: {
					build: {},
					"//#lint": {},
				},
			};
			const serialize = () => {
				const json = JSON.stringify(config);
				return file === "turbo.jsonc"
					? "// Root Turbo configuration\n" + json.replace(/}$/, ",}")
					: json;
			};
			writeFileSync(path, serialize());
			const clean = runBiomeLint(directory, [file]);
			expect(clean.status, clean.output).toBe(0);

			config.tasks["@wallpaperdb/asset#test"] = {};
			writeFileSync(path, serialize());

			const rejected = runBiomeLint(directory, [file]);
			expect(rejected.status, rejected.output).not.toBe(0);
			expect(rejected.output).toContain(
				"Move this task definition to its workspace turbo.json.",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.each([
	["a client checked out from a pool", "await pool.connect();", true],
	["a pool property", "await this.readPool.connect();", true],
	["drizzle over a pool", "drizzle(pool);", true],
	["drizzle with options", "drizzle(options.pool, { schema });", true],
	["drizzle configuration", "drizzle({ client: pool });", true],
	["a shared checkout", "withPostgresClient(pool, work);", false],
	["drizzle over a client", "drizzle(client, { schema });", false],
	["a single pool query", "pool.query('SELECT 1');", false],
	["another connection", "broker.connect();", false],
])(
	"noRawPostgresPool on %s: %s is rejected=%s",
	commandTests,
	(_, source, rejected) => {
		const directory = createScopedBiomeFixture({
			plugins: ["./rules/src/no-raw-postgres-pool.grit"],
			linter: { rules: { preset: "none" } },
		});
		try {
			writeFileSync(join(directory, "store.ts"), `${source}\n`);
			const result = runBiomeLint(directory, ["store.ts"]);
			expect(result.status, result.output).toBe(rejected ? 1 : 0);
			expect(result.output.includes("Use withPostgresClient")).toBe(rejected);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.each([
	["a pool import", "import { Pool } from 'pg';", true],
	["a renamed pool import", 'import { Pool as Database } from "pg";', true],
	[
		"a pool among other imports",
		"import pg, {\n  type PoolClient,\n  Pool,\n} from 'pg';",
		true,
	],
	["a pool of the module", "new pg.Pool({ connectionString });", true],
	["a destructured pool", "const { Pool } = pg;", true],
	[
		"a renamed pool of a dynamic import",
		"const { Pool: Database } = await import('pg');",
		true,
	],
	["a destructured client", "const { Client } = pg;", false],
	["a type-only import", "import type { Pool } from 'pg';", false],
	["an inline type import", "import { Client, type Pool } from 'pg';", false],
	["a single client", "import { Client } from 'pg';", false],
	["another library's pool", "import { Pool } from 'undici';", false],
	[
		"a suppressed import",
		"// biome-ignore lint/plugin/no-raw-test-pool: child process\nimport { Pool } from 'pg';\nnew Pool();",
		false,
	],
])(
	"noRawTestPool on %s: %s is rejected=%s",
	commandTests,
	(_, source, rejected) => {
		const directory = createScopedBiomeFixture({
			plugins: ["./rules/src/no-raw-test-pool.grit"],
			linter: { rules: { preset: "none" } },
		});
		try {
			writeFileSync(join(directory, "store.ts"), `${source}\n`);
			const result = runBiomeLint(directory, ["store.ts"]);
			expect(result.status, result.output).toBe(rejected ? 1 : 0);
			expect(result.output.includes("Open the pool with openPool")).toBe(
				rejected,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"unit coverage reports executed source alongside unloaded TypeScript rules",
	commandTests,
	() => {
		const directory = mkdtempSync(join(tmpdir(), "biome-coverage-fixture-"));
		try {
			writeFileSync(
				join(directory, "pnpm-workspace.yaml"),
				"packages:\n  - packages/*\n",
			);
			const workspace = join(directory, "packages/biome-test-rules");
			mkdirSync(join(workspace, "test"), { recursive: true });
			copyFileSync(
				join(packageRoot, "package.json"),
				join(workspace, "package.json"),
			);
			copyFileSync(
				join(packageRoot, "vitest.config.ts"),
				join(workspace, "vitest.config.ts"),
			);
			cpSync(join(packageRoot, "src"), join(workspace, "src"), {
				recursive: true,
			});
			symlinkSync(
				join(packageRoot, "node_modules"),
				join(workspace, "node_modules"),
			);
			writeFileSync(
				join(workspace, "src/measurement.ts"),
				"export function measured() {\n  return 42;\n}\n",
			);
			writeFileSync(
				join(workspace, "test/coverage.test.ts"),
				`import { expect, test } from 'vitest';
import { measured } from '../src/measurement.ts';
test('executes measured source', { tags: ['scope/detail', 'boundary/unit'] }, () => expect(measured()).toBe(42));`,
			);
			const run = spawnSync(
				process.execPath,
				[
					vitestBin,
					"run",
					"--tags-filter=boundary/unit",
					"--coverage.reportsDirectory=coverage/unit",
				],
				{
					cwd: workspace,
					encoding: "utf8",
					timeout: 30_000,
				},
			);
			expect(run.error).toBe(undefined);
			expect(run.status, run.stdout + run.stderr).toBe(0);
			const reportPath = join(workspace, "coverage/unit/coverage-final.json");
			expect(
				existsSync(reportPath),
				"unit task must produce the collector's Istanbul report",
			).toBeTruthy();
			const coverage: Record<
				string,
				{ path: string; f: Record<string, number>; s: Record<string, number> }
			> = JSON.parse(readFileSync(reportPath, "utf8"));
			const measured = coverage["packages/biome-test-rules/src/measurement.ts"];
			expect(measured?.path).toBe(
				"packages/biome-test-rules/src/measurement.ts",
			);
			expect(Object.values(measured.f).some((hits) => hits > 0)).toBeTruthy();
			expect(Object.values(measured.s).every((hits) => hits > 0)).toBeTruthy();
			for (const file of [
				"syntax.ts",
				"scope.ts",
				"port.ts",
				"retry.ts",
				"ported/valid-expect.ts",
				"ported/valid-expect-in-promise.ts",
				"ported/require-awaited-expect-poll.ts",
			]) {
				const key = `packages/biome-test-rules/src/${file}`;
				const entry = coverage[key];
				expect(
					entry,
					`unloaded maintained rule ${file} must remain visible`,
				).toBeTruthy();
				expect(entry.path).toBe(key);
				expect(Object.values(entry.s).every((hits) => hits === 0)).toBeTruthy();
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"ordinary lint rejects a runner override in root and workspace Vitest configs",
	commandTests,
	() => {
		const directory = createScopedBiomeFixture();
		try {
			const coreDir = writeNestedWorkspaceConfig(directory, "packages/core");
			const rootConfig = join(directory, "vitest.config.mts");
			const coreConfig = join(coreDir, "vitest.config.cts");
			const nativeConfig =
				'import { defineNativeConfig } from "@wallpaperdb/vitest-config";\n' +
				"export default defineNativeConfig({});\n";
			writeFileSync(rootConfig, nativeConfig);
			writeFileSync(coreConfig, nativeConfig);
			expect(runBiomeLint(directory, ["vitest.config.mts"]).status).toBe(0);
			expect(runBiomeLint(coreDir, ["vitest.config.cts"]).status).toBe(0);

			const override = nativeConfig.replace(
				"({})",
				"({ test: { experimental: { viteModuleRunner: true } } })",
			);
			writeFileSync(rootConfig, override);
			writeFileSync(coreConfig, override);
			for (const [cwd, target] of [
				[directory, "vitest.config.mts"],
				[coreDir, "vitest.config.cts"],
			]) {
				const result = runBiomeLint(cwd, [target]);
				expect(result.status, result.output).not.toBe(0);
				expect(result.output).toContain("noVitestRunnerOverride");
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

describe(
	"shared Biome config discovers root and nested workspace test directories and accepts valid assertions",
	commandTests,
	() => {
		const groups = [
			{
				name: "root workspace test layouts",
				cwd: ".",
				paths: [
					"test/integration/biome-discovery-probe.test.ts",
					"scripts/biome-discovery-probe.test.mjs",
					"infra/biome-discovery-probe.test.ts",
				],
			},
			{
				name: "nested workspace test layouts",
				cwd: "apps/sample",
				paths: [
					"apps/sample/test/biome-discovery-probe.test.ts",
					"apps/sample/tests/biome-discovery-probe.test.ts",
					"apps/sample/specs/biome-discovery-probe.test.ts",
					"apps/sample/src/nested/biome-discovery-probe.test.ts",
					"apps/sample/src/nested/biome-discovery-probe.spec.tsx",
					"apps/sample/test/fixtures/biome-discovery-probe.ts",
				],
			},
		];

		for (const group of groups) {
			test(group.name, () => {
				const directory = createScopedBiomeFixture();
				try {
					if (group.cwd !== ".") {
						writeNestedWorkspaceConfig(directory, group.cwd);
					}
					for (const path of group.paths) {
						const fixture = join(directory, path);
						mkdirSync(dirname(fixture), { recursive: true });
						writeFileSync(
							fixture,
							'import { expect } from "vitest";\nexpect(1, 2);\n',
						);
					}
					const lintDir = join(directory, group.cwd);
					const invalid = runBiomeLint(lintDir);
					expect(invalid.status, invalid.output).not.toBe(0);
					for (const path of group.paths) {
						const expectedPath = relative(lintDir, join(directory, path));
						expect(
							invalid.output.includes(expectedPath),
							`expected ${expectedPath} in:\n${invalid.output}`,
						).toBeTruthy();
					}
					expect(invalid.output).toMatch(
						/Expect must have a corresponding matcher/,
					);

					for (const path of group.paths) {
						writeFileSync(
							join(directory, path),
							'import { expect } from "vitest";\nexpect(1).toBe(1);\n',
						);
					}
					const valid = runBiomeLint(lintDir);
					expect(valid.status, valid.output).toBe(0);
				} finally {
					rmSync(directory, { recursive: true, force: true });
				}
			});
		}
	},
);

test(
	"ordinary lint ignores generated sources and deliberately invalid CRAP fixtures",
	commandTests,
	() => {
		const directory = createScopedBiomeFixture();
		try {
			for (const path of [
				"test/fixtures/crap/biome-invalid.test.ts",
				"test/integration/dist/biome-invalid.test.js",
				"test/integration/.next/biome-invalid.test.js",
				"test/integration/valid.test.ts",
			]) {
				const fixture = join(directory, path);
				mkdirSync(dirname(fixture), { recursive: true });
				writeFileSync(
					fixture,
					path.endsWith("/valid.test.ts")
						? 'import { expect } from "vitest";\nexpect(1).toBe(1);\n'
						: 'import { expect } from "vitest";\nexpect(1, 2);\n',
				);
			}
			const clean = runBiomeLint(directory);
			expect(clean.status, clean.output).toBe(0);

			writeFileSync(
				join(directory, "test/integration/invalid.test.ts"),
				'import { expect } from "vitest";\nexpect(1, 2);\n',
			);
			const rejected = runBiomeLint(directory);
			expect(rejected.status, rejected.output).not.toBe(0);
			expect(rejected.output).toMatch(
				/Expect must have a corresponding matcher/,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
