import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test, type TestContext } from "vitest";
import { serviceCompositionTests } from "./test-tags.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const knipBin = join(repositoryRoot, "node_modules", ".bin", "knip");
const turboBin = join(repositoryRoot, "node_modules", ".bin", "turbo");
const productionKnipConfigPath = join(repositoryRoot, "knip.json");
const productionTurboConfigPath = join(repositoryRoot, "turbo.json");

function createFixture(t: TestContext & object) {
	const root = mkdtempSync(join(tmpdir(), "dead-code-checker-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const write = (relativePath: string, content: string) => {
		const target = join(root, relativePath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
		return target;
	};
	return { root, write };
}

function runKnip(cwd: string) {
	return spawnSync(
		knipBin,
		["--no-progress", "--treat-config-hints-as-errors"],
		{
			cwd,
			encoding: "utf8",
			timeout: 30_000,
		},
	);
}

test(
	"configured checker accepts valid monorepo entry points and rejects unused exports, orphaned helpers, unused types, and dead modules",
	serviceCompositionTests,
	(t) => {
		const fixture = createFixture(t);
		const productionKnip = JSON.parse(
			readFileSync(productionKnipConfigPath, "utf8"),
		);

		fixture.write(
			"package.json",
			JSON.stringify({
				name: "@fixture/root",
				private: true,
				type: "module",
				scripts: {
					test: "vitest run",
				},
				devDependencies: {
					vitest: "5.0.2",
				},
			}),
		);
		fixture.write(
			"pnpm-workspace.yaml",
			"packages:\n  - apps/*\n  - packages/*\n  - scripts\n",
		);
		fixture.write(
			"vitest.config.ts",
			"export default { test: { include: ['apps/**/test/**/*.test.ts'] } };\n",
		);
		fixture.write(
			"knip.json",
			JSON.stringify(
				{
					rules: productionKnip.rules,
					ignoreExportsUsedInFile: productionKnip.ignoreExportsUsedInFile,
					workspaces: {
						"apps/web": {
							entry: productionKnip.workspaces["apps/web"].entry,
						},
						scripts: {
							entry: ["maintenance.ts"],
						},
					},
				},
				null,
				2,
			),
		);

		// Workspace package exposing a public entry point via package.json exports.
		fixture.write(
			"packages/shared/package.json",
			JSON.stringify({
				name: "@fixture/shared",
				private: true,
				type: "module",
				exports: {
					".": {
						types: "./src/index.ts",
						import: "./dist/index.js",
					},
				},
			}),
		);
		fixture.write(
			"packages/shared/tsconfig.json",
			JSON.stringify({
				compilerOptions: {
					rootDir: "src",
					outDir: "dist",
				},
				include: ["src/**/*.ts"],
			}),
		);
		fixture.write(
			"packages/shared/src/internal.ts",
			"export function normalizeName(name: string) {\n  return name.trim();\n}\n",
		);
		fixture.write(
			"packages/shared/src/index.ts",
			[
				'import { normalizeName } from "./internal.js";',
				"export function formatGreeting(name: string) {",
				'  return "Hello, " + normalizeName(name);',
				"}",
				"",
			].join("\n"),
		);

		// Deployable backend app with esbuild entry point and capability contract/implementation split.
		fixture.write(
			"apps/api/package.json",
			JSON.stringify({
				name: "@fixture/api",
				private: true,
				type: "module",
				scripts: {
					build: "node esbuild.config.ts",
				},
			}),
		);
		fixture.write(
			"apps/api/esbuild.config.ts",
			"export const buildConfig = { entryPoints: ['src/index.mts'] };\n",
		);
		fixture.write(
			"apps/api/src/capabilities/sample/contract.ts",
			[
				"export interface SampleDetail {",
				"  readonly label: string;",
				"}",
				"export interface SampleRecord {",
				"  readonly id: string;",
				"  readonly detail: SampleDetail;",
				"}",
				"",
			].join("\n"),
		);
		fixture.write(
			"apps/api/src/capabilities/sample/implementation.ts",
			[
				'import type { SampleRecord } from "./contract.js";',
				"function formatLabel(label: string) {",
				"  return label.toUpperCase();",
				"}",
				"export function buildRecord(id: string, label: string): SampleRecord {",
				"  return { id, detail: { label: formatLabel(label) } };",
				"}",
				"",
			].join("\n"),
		);
		fixture.write(
			"apps/api/src/capabilities/sample/index.ts",
			[
				'export type { SampleRecord } from "./contract.js";',
				'export { buildRecord } from "./implementation.js";',
				"",
			].join("\n"),
		);
		fixture.write(
			"apps/api/src/index.mts",
			[
				'import { buildRecord, type SampleRecord } from "./capabilities/sample/index.js";',
				'const record: SampleRecord = buildRecord("1", "ready");',
				"console.log(record.detail.label);",
				"",
			].join("\n"),
		);

		// Frontend app with framework route entry point.
		fixture.write(
			"apps/web/package.json",
			JSON.stringify({
				name: "@fixture/web",
				private: true,
				type: "module",
				scripts: {
					build: "vite build",
				},
				devDependencies: {
					vite: "7.2.4",
				},
			}),
		);
		fixture.write("apps/web/vite.config.ts", "export default {};\n");
		fixture.write(
			"apps/web/src/components/banner.tsx",
			"export function Banner() {\n  return 'ok';\n}\n",
		);
		fixture.write(
			"apps/web/src/routes/about.tsx",
			[
				'import { Banner } from "../components/banner.js";',
				"export const Route = { component: Banner };",
				"",
			].join("\n"),
		);

		// Repository scripts workspace with standalone entry script.
		fixture.write(
			"scripts/package.json",
			JSON.stringify({
				name: "@fixture/scripts",
				private: true,
				type: "module",
			}),
		);
		fixture.write(
			"scripts/lib/helper.ts",
			"export function describeTask() {\n  return 'maintenance';\n}\n",
		);
		fixture.write(
			"scripts/maintenance.ts",
			[
				'import { describeTask } from "./lib/helper.js";',
				"console.log(describeTask());",
				"",
			].join("\n"),
		);

		// Closely related valid case: all legitimate entry points and used exports pass cleanly.
		const validResult = runKnip(fixture.root);
		expect(validResult.error, validResult.error?.message).toBe(undefined);
		expect(validResult.status, validResult.stdout + validResult.stderr).toBe(0);

		// Rejecting defect cases: unused exported helper, exported internal-only helper, unused type, and dead module.
		fixture.write(
			"apps/api/src/capabilities/sample/contract.ts",
			[
				"export interface SampleDetail {",
				"  readonly label: string;",
				"}",
				"export interface SampleRecord {",
				"  readonly id: string;",
				"  readonly detail: SampleDetail;",
				"}",
				"export type UnusedContractType = string;",
				"",
			].join("\n"),
		);
		fixture.write(
			"apps/api/src/capabilities/sample/implementation.ts",
			[
				'import type { SampleRecord } from "./contract.js";',
				"export function internalOnlyHelper(label: string) {",
				"  return label.toUpperCase();",
				"}",
				"export function orphanHelper() {",
				"  return 'never-called';",
				"}",
				"export function buildRecord(id: string, label: string): SampleRecord {",
				"  return { id, detail: { label: internalOnlyHelper(label) } };",
				"}",
				"",
			].join("\n"),
		);
		fixture.write(
			"apps/api/src/capabilities/sample/index.ts",
			[
				'export type { SampleRecord } from "./contract.js";',
				'export { buildRecord, orphanHelper } from "./implementation.js";',
				"",
			].join("\n"),
		);
		fixture.write(
			"apps/api/src/dead-module.ts",
			"export const deadValue = 42;\n",
		);

		const defectResult = runKnip(fixture.root);
		expect(defectResult.error, defectResult.error?.message).toBe(undefined);
		expect(defectResult.status).toBe(1);
		const diagnostics = defectResult.stdout + defectResult.stderr;
		expect(diagnostics).toContain("apps/api/src/dead-module.ts");
		expect(diagnostics).toContain("apps/api/src/capabilities/sample/index.ts");
		expect(diagnostics).toContain("orphanHelper");
		expect(diagnostics).toContain("internalOnlyHelper");
		expect(diagnostics).toContain("UnusedContractType");
	},
);

test(
	"maintained repository passes the configured dead-code checker cleanly",
	serviceCompositionTests,
	() => {
		const result = runKnip(repositoryRoot);
		expect(result.error, result.error?.message).toBe(undefined);
		expect(result.status, result.stdout + result.stderr).toBe(0);
	},
);

test(
	"Turbo caches //#lint:dead-code, ignores gitignored files, and invalidates on knip.json or source edits",
	serviceCompositionTests,
	(t) => {
		const fixture = createFixture(t);
		const productionTurbo = JSON.parse(
			readFileSync(productionTurboConfigPath, "utf8"),
		);
		const productionKnip = JSON.parse(
			readFileSync(productionKnipConfigPath, "utf8"),
		);
		const productionTasks = productionTurbo.tasks;

		fixture.write(
			"package.json",
			JSON.stringify({
				name: "@wallpaperdb/root",
				private: true,
				type: "module",
				packageManager: "pnpm@10.18.3",
				scripts: {
					lint: 'node -e ""',
					"lint:markdown": 'node -e ""',
					"lint:dead-code": `${JSON.stringify(knipBin)} --no-progress --treat-config-hints-as-errors`,
				},
			}),
		);
		fixture.write(
			"pnpm-workspace.yaml",
			"packages:\n  - apps/*\n  - packages/*\n",
		);
		fixture.write(
			"pnpm-lock.yaml",
			"lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n",
		);
		fixture.write(
			".gitignore",
			[
				"node_modules/",
				".turbo/",
				"dist/",
				"*.tsbuildinfo",
				".worktree",
				".env",
				"apps/asset/.authority.json",
			].join("\n"),
		);
		fixture.write("apps/example/.gitignore", "swagger.json\n.vitest/\n");
		fixture.write(
			"turbo.json",
			JSON.stringify({
				futureFlags: productionTurbo.futureFlags,
				tasks: {
					build: productionTasks.build,
					"//#lint": productionTasks["//#lint"],
					"//#lint:markdown": { outputs: [] },
					"//#lint:dead-code": productionTasks["//#lint:dead-code"],
				},
			}),
		);
		fixture.write(
			"knip.json",
			JSON.stringify(
				{
					rules: productionKnip.rules,
					ignoreExportsUsedInFile: productionKnip.ignoreExportsUsedInFile,
				},
				null,
				2,
			),
		);
		fixture.write(
			"packages/vitest-config/package.json",
			JSON.stringify({
				name: "@wallpaperdb/vitest-config",
				private: true,
				type: "module",
				scripts: {
					build: 'node -e ""',
				},
			}),
		);
		fixture.write(
			"apps/example/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example",
				private: true,
				type: "module",
				scripts: {
					start: "node src/index.ts",
				},
			}),
		);
		fixture.write(
			"apps/example/src/helper.ts",
			"export function greet() {\n  return 'hi';\n}\n",
		);
		fixture.write(
			"apps/example/src/index.ts",
			'import { greet } from "./helper.js";\nconsole.log(greet());\n',
		);

		expect(spawnSync("git", ["init", "-q"], { cwd: fixture.root }).status).toBe(
			0,
		);
		expect(spawnSync("git", ["add", "."], { cwd: fixture.root }).status).toBe(
			0,
		);

		const runTurboLint = () =>
			spawnSync(turboBin, ["run", "lint", "--filter=//"], {
				cwd: fixture.root,
				encoding: "utf8",
				timeout: 30_000,
				env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
			});

		const first = runTurboLint();
		expect(first.status, first.stdout + first.stderr).toBe(0);
		expect(first.stdout).toMatch(/\/\/:lint:dead-code: cache miss/);

		const cached = runTurboLint();
		expect(cached.status, cached.stdout + cached.stderr).toBe(0);
		expect(cached.stdout).toMatch(/\/\/:lint:dead-code: cache hit/);

		// Root and nested gitignored build, local worktree, and secret files preserve //#lint:dead-code cache.
		fixture.write("dist/artifact.js", "export const built = 1;\n");
		fixture.write("packages/example/tsconfig.tsbuildinfo", "{}");
		fixture.write("apps/asset/.authority.json", '{"secret":"ephemeral"}');
		fixture.write(".worktree", "COMPOSE_PROJECT_NAME=local\n");
		fixture.write("apps/example/.env", "SECRET=value\n");
		fixture.write("apps/example/swagger.json", '{"openapi":"3.1.0"}');
		fixture.write("apps/example/.vitest/screenshot.png", "png");
		const ignoredArtifacts = runTurboLint();
		expect(
			ignoredArtifacts.status,
			ignoredArtifacts.stdout + ignoredArtifacts.stderr,
		).toBe(0);
		expect(ignoredArtifacts.stdout).toMatch(/\/\/:lint:dead-code: cache hit/);

		// Introducing an unused export in a workspace source file invalidates cache and fails.
		fixture.write(
			"apps/example/src/helper.ts",
			"export function greet() {\n  return 'hi';\n}\nexport function orphaned() {\n  return 'unused';\n}\n",
		);
		const unusedExport = runTurboLint();
		expect(
			unusedExport.status,
			unusedExport.stdout + unusedExport.stderr,
		).not.toBe(0);
		expect(unusedExport.stdout + unusedExport.stderr).toContain("orphaned");

		fixture.write(
			"apps/example/src/helper.ts",
			"export function greet() {\n  return 'hi';\n}\n",
		);
		expect(runTurboLint().status).toBe(0);

		// Editing knip.json invalidates //#lint:dead-code cache.
		fixture.write(
			"knip.json",
			JSON.stringify(
				{
					rules: productionKnip.rules,
					ignoreExportsUsedInFile: productionKnip.ignoreExportsUsedInFile,
					ignore: [],
				},
				null,
				2,
			),
		);
		const configChange = runTurboLint();
		expect(configChange.status, configChange.stdout + configChange.stderr).toBe(
			0,
		);
		expect(configChange.stdout).toMatch(/\/\/:lint:dead-code: cache miss/);
	},
);
