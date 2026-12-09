import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { describe, expect, test } from "vitest";
import { fileURLToPath } from "node:url";
import { serviceCompositionTests } from "./helpers/tags.ts";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const workspaces = [
	"scripts",
	"infra",
	...["apps", "packages"].flatMap((group) =>
		readdirSync(join(repository, group))
			.filter((name) =>
				existsSync(join(repository, group, name, "package.json")),
			)
			.map((name) => `${group}/${name}`),
	),
];

function isolatedRepository() {
	const directory = mkdtempSync(join(tmpdir(), "biome-make-lint-"));
	for (const name of [
		"Makefile",
		"package.json",
		"pnpm-workspace.yaml",
		"pnpm-lock.yaml",
		"turbo.json",
		"biome.json",
		".gitignore",
	])
		copyFileSync(join(repository, name), join(directory, name));
	// Newer Makefiles enter the locked toolchain before workspace tasks. Keep
	// this fixture usable on both sides of that independently landed change.
	for (const name of [
		"mise.toml",
		"mise.lock",
		".npmrc",
		"scripts/mise-shell.sh",
		"scripts/toolchain.ts",
		"packages/coverage-tools/src/crap.config.mts",
		"packages/coverage-tools/src/crap.mts",
		"packages/biome-test-rules/turbo.json",
	]) {
		if (!existsSync(join(repository, name))) continue;
		mkdirSync(dirname(join(directory, name)), { recursive: true });
		copyFileSync(join(repository, name), join(directory, name));
	}
	symlinkSync(
		join(repository, "node_modules"),
		join(directory, "node_modules"),
	);
	for (const workspace of workspaces) {
		const target = join(directory, workspace);
		mkdirSync(target, { recursive: true });
		for (const file of ["package.json", "biome.json", "turbo.json"])
			if (existsSync(join(repository, workspace, file)))
				copyFileSync(join(repository, workspace, file), join(target, file));
		if (existsSync(join(repository, workspace, "node_modules")))
			symlinkSync(
				join(repository, workspace, "node_modules"),
				join(target, "node_modules"),
			);
	}
	const rules = "packages/biome-test-rules";
	// Keep probe diagnostics visible alongside warnings in the adapted sources.
	const manifestPath = join(directory, rules, "package.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	manifest.scripts.lint += " --max-diagnostics=200";
	writeFileSync(manifestPath, JSON.stringify(manifest));
	copyFileSync(
		join(repository, rules, "vitest.config.ts"),
		join(directory, rules, "vitest.config.ts"),
	);
	copyFileSync(
		join(repository, rules, "test-correctness.json"),
		join(directory, rules, "test-correctness.json"),
	);
	cpSync(join(repository, rules, "src"), join(directory, rules, "src"), {
		recursive: true,
	});
	// The coverage collector builds declared dependencies before running tests.
	// Include the shared Vitest policy's real build inputs in the isolated repo.
	for (const file of ["src", "tsconfig.json"])
		cpSync(
			join(repository, "packages/vitest-config", file),
			join(directory, "packages/vitest-config", file),
			{ recursive: true },
		);
	const git = spawnSync("git", ["init", "--quiet", directory], {
		encoding: "utf8",
	});
	expect(git.status, git.stderr).toBe(0);
	gitFixture(directory, ["add", "--", "."]);
	gitFixture(directory, [
		"-c",
		"user.name=Biome regression",
		"-c",
		"user.email=biome@example.invalid",
		"-c",
		"core.hooksPath=/dev/null",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--quiet",
		"-m",
		"Fixture baseline",
	]);
	return directory;
}

function gitFixture(directory: string, args: string[]) {
	const result = spawnSync("git", ["-C", directory, ...args], {
		encoding: "utf8",
	});
	expect(result.status, result.stderr).toBe(0);
}

function makeEnvironment(directory: string): NodeJS.ProcessEnv {
	return {
		...process.env,
		MAKEFLAGS: "",
		MFLAGS: "",
		MAKELEVEL: "0",
		// Cache assertions require execution in this fixture, never a result from
		// another temporary repository or CI's shared remote cache.
		TURBO_CACHE: "local:rw",
		TURBO_CACHE_DIR: join(directory, ".turbo/cache"),
		// This is the reviewed configuration copied into our own temporary fixture.
		MISE_TRUSTED_CONFIG_PATHS: [
			process.env.MISE_TRUSTED_CONFIG_PATHS,
			directory,
		]
			.filter(Boolean)
			.join(":"),
	};
}

function makeLint(directory: string, workspace: string, force = true) {
	const filter = workspace === "root" ? "//" : `@wallpaperdb/${workspace}`;
	// The fixture owns configuration and sources, while dependency builds are
	// validated by repository CI. Run the actual Make/Turbo lint task in isolation.
	const result = spawnSync(
		"make",
		[
			"lint",
			`PACKAGE=${workspace}`,
			`TURBO_FLAGS=--filter=${filter} --only${force ? " --force" : ""}`,
		],
		{
			cwd: directory,
			encoding: "utf8",
			timeout: 30_000,
			env: makeEnvironment(directory),
		},
	);
	expect(result.error).toBe(undefined);
	return { status: result.status, output: result.stdout + result.stderr };
}

function makeRuleTests(directory: string) {
	const env: NodeJS.ProcessEnv = makeEnvironment(directory);
	const result = spawnSync(
		"make",
		[
			"test-unit",
			"PACKAGE=biome-test-rules",
			"TURBO_FLAGS=--filter=@wallpaperdb/biome-test-rules --only",
		],
		{
			cwd: directory,
			encoding: "utf8",
			timeout: 30_000,
			env,
		},
	);
	expect(result.status, result.stdout + result.stderr).toBe(0);
	return result.stdout + result.stderr;
}

test.each(["turbo.json", "turbo.jsonc"])(
	"root lint reports workspace task definitions in %s",
	serviceCompositionTests,
	(file) => {
		const directory = isolatedRepository();
		try {
			const originalPath = join(directory, "turbo.json");
			const path = join(directory, file);
			const config = JSON.parse(readFileSync(originalPath, "utf8"));
			if (file === "turbo.jsonc") rmSync(originalPath);
			const serialize = () => {
				const json = JSON.stringify(config);
				return file === "turbo.jsonc"
					? "// Root Turbo configuration\n" + json.replace(/}$/, ",}")
					: json;
			};
			writeFileSync(path, serialize());
			mkdirSync(join(directory, "test"));
			writeFileSync(
				join(directory, "test/probe.ts"),
				"export const probe = true;",
			);
			copyFileSync(
				join(repository, "vitest.config.ts"),
				join(directory, "vitest.config.ts"),
			);
			const clean = makeLint(directory, "root", false);
			expect(clean.status, clean.output).toBe(0);

			config.tasks["@wallpaperdb/asset#test"] = {};
			writeFileSync(path, serialize());

			const rejected = makeLint(directory, "root", false);
			expect(rejected.status, rejected.output).toBe(2);
			expect(rejected.output).toContain(
				"Move this task definition to its workspace turbo.json.",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"unit coverage combines with the CRAP TypeScript rule inventory",
	serviceCompositionTests,
	() => {
		const directory = isolatedRepository();
		try {
			// Exercise the normal built coverage producer entirely within this fixture.
			for (const file of [
				".dockerignore",
				"packages/coverage-tools/bin/coverage.mjs",
				"packages/coverage-tools/bin/crap.mjs",
				"packages/crap-typescript-core/tsconfig.json",
				"packages/crap-typescript-core/tsconfig.build.json",
				"packages/crap-typescript-core/tsconfig.coverage.json",
				"packages/istanbul-lib-coverage/tsconfig.json",
				"packages/istanbul-lib-coverage/tsconfig.build.json",
				"scripts/tsconfig.coverage.json",
				"scripts/operator-inbox.ts",
				"infra/docker-compose.yml",
				"packages/coverage-tools/tsconfig.json",
				"packages/coverage-tools/turbo.jsonc",
			]) {
				mkdirSync(dirname(join(directory, file)), { recursive: true });
				copyFileSync(join(repository, file), join(directory, file));
			}
			cpSync(
				join(repository, "packages/coverage-tools/src"),
				join(directory, "packages/coverage-tools/src"),
				{ recursive: true },
			);
			cpSync(
				join(repository, "packages/crap-typescript-core/src"),
				join(directory, "packages/crap-typescript-core/src"),
				{ recursive: true },
			);
			for (const segment of ["src", "test"]) {
				const path = `packages/istanbul-lib-coverage/${segment}`;
				cpSync(join(repository, path), join(directory, path), {
					recursive: true,
				});
			}
			const workspace = join(directory, "packages/biome-test-rules");
			mkdirSync(join(workspace, "src"), { recursive: true });
			mkdirSync(join(workspace, "test"));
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
			gitFixture(directory, ["add", "--", "."]);
			makeRuleTests(directory);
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
			const unmeasured = coverage["packages/biome-test-rules/src/syntax.ts"];
			expect(
				unmeasured,
				"unloaded maintained rules must remain visible",
			).toBeTruthy();
			expect(
				Object.values(unmeasured.s).every((hits) => hits === 0),
			).toBeTruthy();
			const env: NodeJS.ProcessEnv = {
				...makeEnvironment(directory),
				PACKAGE: "biome-test-rules",
			};
			const runCollector = (mode: string) =>
				spawnSync(
					"make",
					[
						mode === "report" ? "crap" : "check-crap",
						"PACKAGE=biome-test-rules",
						"CRAP_THRESHOLD=0",
						// The fixture's tagged integration selection needs no Docker lease.
						"COVERAGE_DOCKER=0",
					],
					{
						cwd: directory,
						encoding: "utf8",
						timeout: 60_000,
						env: { ...env, CRAP_THRESHOLD: "0" },
					},
				);
			const report = runCollector("report");
			expect(report.status, report.stdout + report.stderr).toBe(0);
			for (const file of [
				"syntax.ts",
				"scope.ts",
				"port.ts",
				"retry.ts",
				"ported/valid-expect.ts",
				"ported/valid-expect-in-promise.ts",
				"ported/require-awaited-expect-poll.ts",
			])
				expect(
					report.stdout.includes(`src/${file}`),
					`missing ${file}: ${report.stdout}`,
				).toBeTruthy();
			expect(report.stdout).toMatch(
				/0\.00%\tpackages\/biome-test-rules\/src\/syntax\.ts:/,
			);
			expect(report.stdout).toMatch(
				/100\.00%\tpackages\/biome-test-rules\/src\/measurement\.ts:/,
			);
			const check = runCollector("check");
			expect(
				check.status,
				"unmeasured rules must not silently pass a zero threshold",
			).not.toBe(0);
			expect(check.stdout + check.stderr).toMatch(
				/CRAP: \d+ of \d+ functions exceed 0\./,
			);
			expect(check.stdout + check.stderr).not.toMatch(
				/ENOENT|No in-scope source|Cannot combine coverage/,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

function installRuleTestCounter(directory: string) {
	const workspace = join(directory, "packages/biome-test-rules");
	mkdirSync(join(workspace, "test"));
	mkdirSync(join(workspace, ".turbo"));
	const count = join(workspace, ".turbo/executions");
	writeFileSync(
		join(workspace, "test/cache.test.ts"),
		`import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, test } from 'vitest';
test('records actual execution', { tags: ['scope/detail', 'boundary/unit'] }, () => {
  const path = '.turbo/executions';
  const previous = existsSync(path) ? Number(readFileSync(path, 'utf8')) : 0;
  writeFileSync(path, String(previous + 1));
  expect(readFileSync(path, 'utf8')).toBe(String(previous + 1));
});`,
	);
	gitFixture(directory, ["add", "--", "."]);
	return count;
}

test(
	"rule-test cache reruns for staged and untracked discovered source tests",
	serviceCompositionTests,
	() => {
		const directory = isolatedRepository();
		try {
			const count = installRuleTestCounter(directory);
			makeRuleTests(directory);
			expect(readFileSync(count, "utf8")).toBe("1");
			expect(makeRuleTests(directory)).toMatch(/cache hit/);
			expect(readFileSync(count, "utf8")).toBe("1");
			let executions = 1;
			for (const extension of ["ts", "js", "mjs"])
				for (const staged of [true, false]) {
					const fixture = join(
						directory,
						`apps/docs/src/cache-${staged}.test.${extension}`,
					);
					mkdirSync(dirname(fixture), { recursive: true });
					writeFileSync(fixture, "export const value = 1;");
					if (staged)
						gitFixture(directory, ["add", "--", relative(directory, fixture)]);
					makeRuleTests(directory);
					expect(
						readFileSync(count, "utf8"),
						`${extension}, ${staged ? "staged" : "untracked"}`,
					).toBe(String(++executions));
				}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"root lint cache changes when the shared rules or configuration changes",
	serviceCompositionTests,
	() => {
		for (const changed of ["rules", "configuration"]) {
			const directory = isolatedRepository();
			try {
				const fixture = join(directory, "test/cache.test.ts");
				mkdirSync(dirname(fixture), { recursive: true });
				writeFileSync(
					fixture,
					'import { expect } from "vitest"; expect(1).toBe(1);',
				);
				const policy = join(directory, "packages/biome-test-rules");
				const rule = join(policy, "src/correctness.ts");
				const stricter = readFileSync(rule, "utf8").replace(
					"maxArgs: 2",
					"maxArgs: 2, minArgs: 2",
				);
				writeFileSync(join(policy, "src/stricter.ts"), stricter);
				expect(makeLint(directory, "root", false).status).toBe(0);
				expect(makeLint(directory, "root", false).output).toMatch(/cache hit/);
				if (changed === "rules") writeFileSync(rule, stricter);
				else {
					const configPath = join(policy, "test-correctness.json");
					writeFileSync(
						configPath,
						readFileSync(configPath, "utf8").replace(
							"src/correctness.ts",
							"src/stricter.ts",
						),
					);
				}
				const result = makeLint(directory, "root", false);
				expect(result.status, `${changed}: ${result.output}`).not.toBe(0);
				expect(result.output).toMatch(/Expect requires at least/);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		}
	},
);

test(
	"ordinary lint rejects a runner override in root and workspace Vitest configs",
	serviceCompositionTests,
	() => {
		const directory = isolatedRepository();
		try {
			mkdirSync(join(directory, "test"));
			const rootConfig = join(directory, "vitest.config.mts");
			const coreConfig = join(directory, "packages/core/vitest.config.cts");
			const nativeConfig =
				'import { defineNativeConfig } from "@wallpaperdb/vitest-config"; ' +
				"export default defineNativeConfig({});";
			writeFileSync(rootConfig, nativeConfig);
			writeFileSync(coreConfig, nativeConfig);
			expect(makeLint(directory, "root", false).status).toBe(0);
			expect(makeLint(directory, "root", false).output).toMatch(/cache hit/);

			const override = nativeConfig.replace(
				"({})",
				"({ test: { experimental: { viteModuleRunner: true } } })",
			);
			writeFileSync(rootConfig, override);
			writeFileSync(coreConfig, override);
			for (const workspace of ["root", "core"]) {
				const result = makeLint(directory, workspace, false);
				expect(result.status, result.output).not.toBe(0);
				expect(result.output).toContain("noVitestRunnerOverride");
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

function sourceTestDirectory(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		if (entry.isFile() && /\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name))
			return path;
		if (entry.isDirectory()) {
			const found = sourceTestDirectory(join(path, entry.name));
			if (found) return found;
		}
	}
	return undefined;
}

describe(
	"Make lint discovers each workspace's actual test directories and accepts valid assertions",
	serviceCompositionTests,
	() => {
		const fixtures = [
			["root", "test/integration/biome-discovery-probe.test.ts"],
		];
		for (const workspace of workspaces) {
			const manifest = JSON.parse(
				readFileSync(join(repository, workspace, "package.json"), "utf8"),
			);
			if (!manifest.scripts?.lint) continue;
			const name = manifest.name.replace("@wallpaperdb/", "");
			for (const subdirectory of ["test", "tests", "specs"])
				if (existsSync(join(repository, workspace, subdirectory)))
					fixtures.push([
						name,
						`${workspace}/${subdirectory}/biome-discovery-probe.test.ts`,
					]);
			const embedded = sourceTestDirectory(join(repository, workspace, "src"));
			if (embedded)
				fixtures.push([
					name,
					`${relative(repository, embedded)}/biome-discovery-probe.test.ts`,
				]);
		}
		fixtures.push(
			["scripts", "scripts/biome-discovery-probe.test.mjs"],
			["infra-local", "infra/biome-discovery-probe.test.ts"],
			["user", "apps/user/test/fixtures/biome-discovery-probe.ts"],
		);
		for (const [workspace, path] of fixtures) {
			test(`${workspace}: ${path}`, () => {
				const directory = isolatedRepository();
				try {
					const fixture = join(directory, path);
					mkdirSync(dirname(fixture), { recursive: true });
					writeFileSync(
						fixture,
						'import { expect } from "vitest";\nexpect(1, 2);\n',
					);
					const invalid = makeLint(directory, workspace);
					expect(invalid.status, path).not.toBe(0);
					expect(
						invalid.output.includes(basename(path)),
						invalid.output,
					).toBeTruthy();
					expect(invalid.output, path).toMatch(
						/Expect must have a corresponding matcher/,
					);
					writeFileSync(
						fixture,
						'import { expect } from "vitest";\nexpect(1).toBe(1);\n',
					);
					const valid = makeLint(directory, workspace);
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
	serviceCompositionTests,
	() => {
		const directory = isolatedRepository();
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
			const result = makeLint(directory, "root");
			expect(result.status, result.output).toBe(0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"workspace lint enforces non-null assertion and process.env boundaries",
	serviceCompositionTests,
	() => {
		const directory = isolatedRepository();
		try {
			const assetCapability = join(
				directory,
				"apps/asset/src/capabilities/probe/handler.ts",
			);
			const assetConfig = join(directory, "apps/asset/src/config.ts");
			const assetTest = join(directory, "apps/asset/test/probe.ts");
			mkdirSync(dirname(assetCapability), { recursive: true });
			mkdirSync(dirname(assetTest), { recursive: true });
			writeFileSync(
				assetCapability,
				"export function readValue(value?: string) {\n  if (value === undefined) return '';\n  return value;\n}\n",
			);
			writeFileSync(
				assetConfig,
				"export function loadPort() {\n  return process.env.PORT ?? '3000';\n}\n",
			);
			writeFileSync(
				assetTest,
				"export function probe(value?: string) {\n  return process.env.PROBE ?? value!;\n}\n",
			);
			const cleanAsset = makeLint(directory, "asset", false);
			expect(cleanAsset.status, cleanAsset.output).toBe(0);

			writeFileSync(
				assetCapability,
				"export function bad(value?: string) {\n  return process.env.SECRET ?? value!;\n}\n",
			);
			const rejectedAsset = makeLint(directory, "asset", false);
			expect(rejectedAsset.status, rejectedAsset.output).not.toBe(0);
			expect(rejectedAsset.output).toMatch(/lint\/style\/noNonNullAssertion/);
			expect(rejectedAsset.output).toMatch(/lint\/style\/noProcessEnv/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.each(["gateway", "ingestor"] as const)(
	"workspace lint cache invalidates for %s when root biome.json changes",
	serviceCompositionTests,
	(workspace) => {
		const directory = isolatedRepository();
		try {
			const rootBiomePath = join(directory, "biome.json");
			const originalBiome = readFileSync(rootBiomePath, "utf8");
			const relaxedBiome = JSON.parse(originalBiome);
			relaxedBiome.linter.rules.style.noProcessEnv = "off";
			writeFileSync(rootBiomePath, JSON.stringify(relaxedBiome, null, 2));

			const probe = join(
				directory,
				`apps/${workspace}/src/capabilities/probe/cache.ts`,
			);
			mkdirSync(dirname(probe), { recursive: true });
			writeFileSync(probe, "export const value = process.env.CACHE_PROBE;\n");
			const first = makeLint(directory, workspace, false);
			expect(first.status, first.output).toBe(0);
			const cached = makeLint(directory, workspace, false);
			expect(cached.status, cached.output).toBe(0);
			expect(cached.output).toMatch(/cache hit/);

			writeFileSync(rootBiomePath, originalBiome);

			const invalidated = makeLint(directory, workspace, false);
			expect(invalidated.status, invalidated.output).not.toBe(0);
			expect(invalidated.output).toMatch(/lint\/style\/noProcessEnv/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"workspace lint enforces noTypeAssertion boundary",
	serviceCompositionTests,
	() => {
		const directory = isolatedRepository();
		try {
			const assetCapability = join(
				directory,
				"apps/asset/src/capabilities/probe/cast.ts",
			);
			const assetTest = join(directory, "apps/asset/test/cast.test.ts");
			mkdirSync(dirname(assetCapability), { recursive: true });
			mkdirSync(dirname(assetTest), { recursive: true });
			writeFileSync(
				assetCapability,
				[
					'export const allowed = ["ok"] as const;',
					"export function parse(text: string) {",
					"  const raw = JSON.parse(text) as unknown;",
					'  return typeof raw === "string" ? raw : "";',
					"}",
					"",
				].join("\n"),
			);
			writeFileSync(
				assetTest,
				"export const fixture = ({ id: '1' } as unknown) as { id: string };\n",
			);
			const clean = makeLint(directory, "asset", false);
			expect(clean.status, clean.output).toBe(0);

			writeFileSync(
				assetCapability,
				"export function unsafe(input: unknown) { return input as { id: string }; }\n",
			);
			const rejected = makeLint(directory, "asset", false);
			expect(rejected.status, rejected.output).not.toBe(0);
			expect(rejected.output).toMatch(/noTypeAssertion:/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.each([
	["asset", "plugin"],
	["asset", "configuration"],
	["gateway", "plugin"],
	["gateway", "configuration"],
] as const)(
	"workspace lint cache invalidates for %s when noTypeAssertion %s changes",
	serviceCompositionTests,
	(workspace, changed) => {
		const directory = isolatedRepository();
		try {
			const probe = join(
				directory,
				`apps/${workspace}/src/capabilities/probe/cache-cast.ts`,
			);
			mkdirSync(dirname(probe), { recursive: true });
			writeFileSync(
				probe,
				"export function safe(text: string) { return JSON.parse(text) as unknown; }\n",
			);

			const policyDir = join(directory, "packages/biome-test-rules");
			const stricterPlugin = [
				'import { ast, defineRule, registerDiagnostic } from "@biomejs/runtime/plugin";',
				"export const noTypeAssertion = defineRule({",
				'  query: ast("TS_AS_EXPRESSION"),',
				"  run(node) {",
				'    registerDiagnostic(node, "error", "noTypeAssertion: stricter cache probe");',
				"  },",
				"});",
				"",
			].join("\n");
			writeFileSync(join(policyDir, "src/stricter-cast.ts"), stricterPlugin);

			expect(makeLint(directory, workspace, false).status).toBe(0);
			const cached = makeLint(directory, workspace, false);
			expect(cached.status, cached.output).toBe(0);
			expect(cached.output).toMatch(/cache hit/);

			if (changed === "plugin") {
				writeFileSync(
					join(policyDir, "src/no-type-assertion.ts"),
					stricterPlugin,
				);
			} else {
				const configPath = join(policyDir, "test-correctness.json");
				writeFileSync(
					configPath,
					readFileSync(configPath, "utf8").replace(
						"./src/no-type-assertion.ts",
						"./src/stricter-cast.ts",
					),
				);
			}

			const invalidated = makeLint(directory, workspace, false);
			expect(invalidated.status, invalidated.output).not.toBe(0);
			expect(invalidated.output).toContain(
				"noTypeAssertion: stricter cache probe",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"workspace lint enforces backend Effect runtime and logError cause boundaries while excluding frontend",
	serviceCompositionTests,
	() => {
		const directory = isolatedRepository();
		try {
			const assetCapability = join(
				directory,
				"apps/asset/src/capabilities/probe/effect.ts",
			);
			const assetHttp = join(directory, "apps/asset/src/http/probe.ts");
			const webProbe = join(
				directory,
				"apps/web/src/capabilities/probe/effect.ts",
			);
			mkdirSync(dirname(assetCapability), { recursive: true });
			mkdirSync(dirname(assetHttp), { recursive: true });
			mkdirSync(dirname(webProbe), { recursive: true });
			writeFileSync(
				assetCapability,
				"export function ok(Effect: { logError: (...a: unknown[]) => unknown }, cause: unknown) { return Effect.logError('Failed', { cause }); }\n",
			);
			writeFileSync(
				assetHttp,
				"export function run(Effect: { runPromise: (x: unknown) => unknown }, eff: unknown) { return Effect.runPromise(eff); }\n",
			);
			writeFileSync(
				webProbe,
				"export function client(Effect: { runPromise: (x: unknown) => unknown; logError: (m: string) => unknown }, eff: unknown) { Effect.logError('Client error'); return Effect.runPromise(eff); }\n",
			);
			const cleanAsset = makeLint(directory, "asset", false);
			expect(cleanAsset.status, cleanAsset.output).toBe(0);
			const cleanWeb = makeLint(directory, "web", false);
			expect(cleanWeb.status, cleanWeb.output).toBe(0);

			writeFileSync(
				assetCapability,
				"export function bad(Effect: { runPromise: (x: unknown) => unknown; logError: (m: string) => unknown }, eff: unknown) { Effect.logError('Missing cause'); return Effect.runPromise(eff); }\n",
			);
			const rejectedAsset = makeLint(directory, "asset", false);
			expect(rejectedAsset.status, rejectedAsset.output).not.toBe(0);
			expect(rejectedAsset.output).toMatch(/noEffectRuntimeExecution:/);
			expect(rejectedAsset.output).toMatch(/requireEffectLogErrorCause:/);

			writeFileSync(
				assetCapability,
				"export function plain() { throw new Error('plain'); }\n",
			);
			writeFileSync(
				webProbe,
				"export function plainClient() { throw new Error('client'); }\n",
			);
			const rejectedPlain = makeLint(directory, "asset", false);
			expect(rejectedPlain.status, rejectedPlain.output).not.toBe(0);
			expect(rejectedPlain.output).toMatch(/noPlainError:/);
			const allowedWebPlain = makeLint(directory, "web", false);
			expect(allowedWebPlain.status, allowedWebPlain.output).toBe(0);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"workspace lint enforces noAboutBlankProblemType in backend HTTP code and noTestSetTimeout only in tests",
	serviceCompositionTests,
	() => {
		const directory = isolatedRepository();
		try {
			const assetHttp = join(directory, "apps/asset/src/http/problem.ts");
			const assetTest = join(directory, "apps/asset/test/sleep.test.ts");
			const webComponent = join(directory, "apps/web/src/components/blank.tsx");
			mkdirSync(dirname(assetHttp), { recursive: true });
			mkdirSync(dirname(assetTest), { recursive: true });
			mkdirSync(dirname(webComponent), { recursive: true });

			writeFileSync(
				assetHttp,
				[
					'export const problem = { type: "https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/not-found.md", status: 404 };',
					"export function schedule(fn: () => void) { return setTimeout(fn, 50); }",
					"",
				].join("\n"),
			);
			writeFileSync(
				assetTest,
				"export async function wait(vi: { waitFor: (fn: () => void) => Promise<void> }) { await vi.waitFor(() => {}); }\n",
			);
			writeFileSync(webComponent, 'export const blankUrl = "about:blank";\n');

			const cleanAsset = makeLint(directory, "asset", false);
			expect(cleanAsset.status, cleanAsset.output).toBe(0);
			const cleanWeb = makeLint(directory, "web", false);
			expect(cleanWeb.status, cleanWeb.output).toBe(0);

			writeFileSync(
				assetHttp,
				'export const badProblem = { type: "about:blank", status: 500 };\n',
			);
			writeFileSync(
				assetTest,
				"export async function sleep() { await new Promise((resolve) => setTimeout(resolve, 50)); }\n",
			);
			const rejected = makeLint(directory, "asset", false);
			expect(rejected.status, rejected.output).not.toBe(0);
			expect(rejected.output).toMatch(/noAboutBlankProblemType:/);
			expect(rejected.output).toMatch(/noTestSetTimeout:/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.each([
	["asset", "no-effect-runtime-execution.ts", "noEffectRuntimeExecution"],
	[
		"gateway",
		"require-effect-log-error-cause.ts",
		"requireEffectLogErrorCause",
	],
	["asset", "no-plain-error.ts", "noPlainError"],
	["asset", "no-about-blank-problem-type.ts", "noAboutBlankProblemType"],
	["asset", "no-test-set-timeout.ts", "noTestSetTimeout"],
] as const)(
	"workspace lint cache invalidates for %s when %s changes",
	serviceCompositionTests,
	(workspace, pluginFile, ruleName) => {
		const directory = isolatedRepository();
		try {
			const probe = join(
				directory,
				ruleName === "noTestSetTimeout"
					? `apps/${workspace}/test/cache-timer.test.ts`
					: `apps/${workspace}/src/capabilities/probe/cache-effect.ts`,
			);
			mkdirSync(dirname(probe), { recursive: true });
			writeFileSync(
				probe,
				ruleName === "noTestSetTimeout"
					? "export function probe(fn: () => void) { return fn(); }\n"
					: "export function ok(Effect: { logError: (...a: unknown[]) => unknown }, cause: unknown) { return Effect.logError('Failed', { cause }); }\n",
			);

			expect(makeLint(directory, workspace, false).status).toBe(0);
			const cached = makeLint(directory, workspace, false);
			expect(cached.status, cached.output).toBe(0);
			expect(cached.output).toMatch(/cache hit/);

			const pluginPath = join(
				directory,
				"packages/biome-test-rules/src",
				pluginFile,
			);
			writeFileSync(
				pluginPath,
				[
					'import { ast, defineRule, registerDiagnostic } from "@biomejs/runtime/plugin";',
					`export const ${ruleName} = defineRule({`,
					'  query: ast("JS_CALL_EXPRESSION"),',
					"  run(node) {",
					`    registerDiagnostic(node, "error", "${ruleName}: cache invalidation probe");`,
					"  },",
					"});",
					"",
				].join("\n"),
			);

			const invalidated = makeLint(directory, workspace, false);
			expect(invalidated.status, invalidated.output).not.toBe(0);
			expect(invalidated.output).toContain(
				`${ruleName}: cache invalidation probe`,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

describe(
	"rule-test cache tracks copied configuration and ignore policy",
	serviceCompositionTests,
	() => {
		for (const path of [
			"scripts/biome.json",
			"infra/biome.json",
			".gitignore",
			"packages/coverage-tools/src/crap.config.mts",
			"packages/coverage-tools/src/crap.mts",
			// Present after the independent locked-toolchain change lands.
			...[
				"mise.toml",
				"mise.lock",
				".npmrc",
				"scripts/mise-shell.sh",
				"scripts/toolchain.ts",
			].filter((path) => existsSync(join(repository, path))),
		])
			test(path, () => {
				const directory = isolatedRepository();
				try {
					const count = installRuleTestCounter(directory);
					makeRuleTests(directory);
					expect(readFileSync(count, "utf8")).toBe("1");
					expect(makeRuleTests(directory)).toMatch(/cache hit/);
					expect(readFileSync(count, "utf8")).toBe("1");
					const config = join(directory, path);
					writeFileSync(
						config,
						path.endsWith(".mjs") ||
							path.endsWith(".mts") ||
							path.endsWith(".ts")
							? readFileSync(config, "utf8") +
									(path === "packages/coverage-tools/src/crap.mts"
										? "\nthrow new Error('Collector changed after caching');\n"
										: "\n// Collector policy changed.\n")
							: [
										"mise.toml",
										"mise.lock",
										".npmrc",
										"scripts/mise-shell.sh",
									].includes(path)
								? readFileSync(config, "utf8") +
									"\n# Fixture toolchain policy changed.\n"
								: path === ".gitignore"
									? readFileSync(config, "utf8") +
										"\napps/docs/src/ignored.test.ts\n"
									: JSON.stringify({
											files: { includes: ["*.json"] },
											linter: { rules: { preset: "none" } },
										}),
					);
					gitFixture(directory, ["add", "--", path]);
					makeRuleTests(directory);
					expect(readFileSync(count, "utf8"), path).toBe("2");
				} finally {
					rmSync(directory, { recursive: true, force: true });
				}
			});
	},
);
