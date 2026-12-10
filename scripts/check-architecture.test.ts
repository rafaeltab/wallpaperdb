import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type TestContext } from "vitest";
import { fileURLToPath } from "node:url";
import { serviceCompositionTests } from "./test-tags.ts";

const repository = fileURLToPath(new URL("../", import.meta.url));

function fixture(
	t: TestContext & object,
	allowedCapabilityDependencies = {},
	configOverrides = {},
) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "architecture-"));
	t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	const example = path.join(root, "apps/example");
	for (const directory of [
		"scripts/lib",
		"packages",
		"apps/example/src",
		"apps/example/test",
	]) {
		fs.mkdirSync(path.join(root, directory), { recursive: true });
	}
	fs.copyFileSync(
		path.join(repository, "scripts/check-architecture.ts"),
		path.join(root, "scripts/check-architecture.ts"),
	);
	fs.copyFileSync(
		path.join(repository, "scripts/lib/architecture-config.ts"),
		path.join(root, "scripts/lib/architecture-config.ts"),
	);
	fs.writeFileSync(
		path.join(example, "package.json"),
		JSON.stringify({ name: "@wallpaperdb/example", type: "module" }),
	);
	fs.writeFileSync(
		path.join(example, "quality.config.json"),
		JSON.stringify({
			allowedCapabilityDependencies,
			publicModules: ["adapters/search"],
			...configOverrides,
		}),
	);
	fs.symlinkSync(
		path.join(repository, "scripts/node_modules"),
		path.join(example, "node_modules"),
		"dir",
	);

	function write(
		relative: string,
		content: string | NodeJS.ArrayBufferView<ArrayBufferLike>,
	) {
		const filename = path.join(root, relative);
		fs.mkdirSync(path.dirname(filename), { recursive: true });
		fs.writeFileSync(filename, content);
		return filename;
	}
	return {
		root,
		write,
		source: (relative: string, content: string) =>
			write(`apps/example/src/${relative}`, content),
		run() {
			const result = spawnSync(
				process.execPath,
				[path.join(root, "scripts/check-architecture.ts"), "apps/example"],
				{
					cwd: root,
					encoding: "utf8",
					timeout: 30_000,
				},
			);
			expect(result.error, result.error?.message).toBe(undefined);
			return result;
		},
	};
}

test(
	"ingestor capability arrangement accepts a public upload call and private collaborators",
	serviceCompositionTests,
	(t) => {
		const project = fixture(
			t,
			{},
			{
				publicModules: ["adapters/events"],
			},
		);
		project.source(
			"capabilities/ingestion/contract.ts",
			"export type UploadInput = string;\n",
		);
		project.source(
			"capabilities/ingestion/private.ts",
			"export const normalize = (value: string) => value.trim();\nexport const upload = normalize;\n",
		);
		project.source(
			"capabilities/ingestion/index.ts",
			"export type { UploadInput } from './contract.js';\nexport { upload } from './private.js';\n",
		);
		project.source(
			"capabilities/admission/contract.ts",
			"export type AdmissionInput = string;\n",
		);
		project.source(
			"capabilities/admission/private.ts",
			"import { upload } from '../ingestion/index.js';\nexport const admit = upload;\n",
		);
		project.source(
			"capabilities/admission/index.ts",
			"export type { AdmissionInput } from './contract.js';\nexport { admit } from './private.js';\n",
		);
		project.source(
			"adapters/events/index.ts",
			"export const publish = () => {};\n",
		);
		project.source(
			"app.ts",
			"import { upload } from './capabilities/ingestion/index.js';\nexport const run = upload;\n",
		);
		expect(project.run().status).toBe(0);
		project.source(
			"capabilities/admission/private.ts",
			"import { normalize } from '../ingestion/private.js';\nexport const admit = normalize;\n",
		);
		const rejected = project.run();
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toMatch(
			/admission\/private\.ts:1: import capabilities\/ingestion through its index\.ts entry point/,
		);
	},
);

function runWorkspaceCheck(root: string) {
	fs.copyFileSync(
		path.join(repository, "scripts/check-architecture-workspaces.ts"),
		path.join(root, "scripts/check-architecture-workspaces.ts"),
	);
	const result = spawnSync(
		process.execPath,
		[path.join(root, "scripts/check-architecture-workspaces.ts")],
		{
			cwd: root,
			encoding: "utf8",
		},
	);
	expect(result.error, result.error?.message).toBe(undefined);
	return result;
}

function setupTurboWorkspace(
	project: ReturnType<typeof fixture>,
	options: {
		readonly workspaceScript: string;
		readonly exampleArchitectureScript: string;
		readonly includeOtherPackage?: boolean;
		readonly includeDockerfile?: boolean;
	},
) {
	validGraph(project);
	project.write(
		"package.json",
		JSON.stringify({
			name: "@wallpaperdb/root",
			private: true,
			packageManager: "pnpm@10.18.3",
			scripts: { "architecture:workspaces": options.workspaceScript },
		}),
	);
	project.write(
		"pnpm-workspace.yaml",
		"packages:\n  - apps/*\n  - packages/*\n",
	);
	project.write(
		"pnpm-lock.yaml",
		options.includeOtherPackage
			? "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n  apps/example: {}\n  packages/other: {}\n"
			: "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n  apps/example: {}\n",
	);
	project.write(".gitignore", "node_modules/\n.turbo/\n");
	const productionConfiguration = JSON.parse(
		fs.readFileSync(path.join(repository, "turbo.json"), "utf8"),
	);
	const productionTasks = productionConfiguration.tasks;
	project.write(
		"turbo.json",
		JSON.stringify({
			futureFlags: productionConfiguration.futureFlags,
			tasks: {
				"//#architecture:workspaces":
					productionTasks["//#architecture:workspaces"],
				"lint:architecture": productionTasks["lint:architecture"],
			},
		}),
	);
	fs.copyFileSync(
		path.join(repository, "scripts/check-architecture-workspaces.ts"),
		path.join(project.root, "scripts/check-architecture-workspaces.ts"),
	);
	if (options.includeDockerfile) {
		project.write("apps/example/Dockerfile", "FROM scratch\n");
	}
	project.write(
		"apps/example/package.json",
		JSON.stringify({
			name: "@wallpaperdb/example",
			type: "module",
			scripts: {
				"lint:architecture": options.exampleArchitectureScript,
			},
		}),
	);
	if (options.includeOtherPackage) {
		project.write(
			"packages/other/package.json",
			JSON.stringify({ name: "@wallpaperdb/other" }),
		);
		project.write(
			"packages/other/test/consumer.ts",
			"export const consumer = true;\n",
		);
	}
	expect(spawnSync("git", ["init", "-q"], { cwd: project.root }).status).toBe(
		0,
	);
	expect(spawnSync("git", ["add", "."], { cwd: project.root }).status).toBe(0);
	const turbo = path.join(repository, "node_modules/.bin/turbo");
	return (...args: string[]) =>
		spawnSync(turbo, ["run", ...args], {
			cwd: project.root,
			encoding: "utf8",
			timeout: 30_000,
			env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" },
		});
}

test(
	"Turbo reuses architecture results for skill metadata and invalidates them for cross-workspace imports",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		const runTurbo = setupTurboWorkspace(project, {
			workspaceScript: 'node -e ""',
			exampleArchitectureScript:
				"node ../../scripts/check-architecture.ts apps/example",
			includeOtherPackage: true,
			includeDockerfile: true,
		});
		const run = () =>
			runTurbo("lint:architecture", "--filter=@wallpaperdb/example");
		const first = run();
		expect(first.status, first.stdout + first.stderr).toBe(0);
		const cached = run();
		expect(cached.status, cached.stdout + cached.stderr).toBe(0);
		expect(
			cached.stdout,
			`${first.stdout}\nSECOND RUN\n${cached.stdout}`,
		).toMatch(/cache hit/);
		project.write(".agents/skills/example/SKILL.md", "# Example\n");
		project.write(
			".agents/skills/example/agents/openai.yaml",
			"policy:\n  allow_implicit_invocation: false\n",
		);
		const skillChange = run();
		expect(skillChange.status, skillChange.stdout + skillChange.stderr).toBe(0);
		expect(skillChange.stdout.match(/cache hit/g) ?? []).toHaveLength(2);
		project.write(
			"packages/other/test/consumer.ts",
			"import '@wallpaperdb/example/catalogue';\n",
		);
		const changed = run();
		expect(changed.status, changed.stdout + changed.stderr).toBe(1);
		expect(changed.stdout + changed.stderr).toMatch(
			/another workspace must communicate with the example/,
		);
	},
);

test(
	"Turbo invalidates architecture workspace checks when a non-Dockerfile capability app is added",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		const runTurbo = setupTurboWorkspace(project, {
			workspaceScript: "node scripts/check-architecture-workspaces.ts",
			exampleArchitectureScript: "wallpaperdb-check-architecture apps/example",
		});
		const first = runTurbo("//#architecture:workspaces");
		expect(first.status, first.stdout + first.stderr).toBe(0);
		const cached = runTurbo("//#architecture:workspaces");
		expect(cached.status, cached.stdout + cached.stderr).toBe(0);
		expect(cached.stdout).toMatch(/cache hit/);

		project.write(
			"apps/worker/package.json",
			JSON.stringify({ name: "@wallpaperdb/worker" }),
		);
		project.write(
			"apps/worker/src/capabilities/jobs/index.ts",
			"export type { Job } from './contract.js';\n",
		);
		const invalidated = runTurbo("//#architecture:workspaces");
		expect(invalidated.status, invalidated.stdout + invalidated.stderr).toBe(1);
		expect(invalidated.stdout + invalidated.stderr).toMatch(
			/worker.*quality\.config\.json/,
		);
	},
);

test(
	"Turbo invalidates both workspace and package architecture checks when scripts/lib/architecture-config.ts changes",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		const runTurbo = setupTurboWorkspace(project, {
			workspaceScript: 'node -e ""',
			exampleArchitectureScript:
				"node ../../scripts/check-architecture.ts apps/example",
		});
		const first = runTurbo(
			"lint:architecture",
			"--filter=@wallpaperdb/example",
		);
		expect(first.status, first.stdout + first.stderr).toBe(0);
		const cached = runTurbo(
			"lint:architecture",
			"--filter=@wallpaperdb/example",
		);
		expect(cached.status, cached.stdout + cached.stderr).toBe(0);
		expect(cached.stdout.match(/cache hit/g) ?? []).toHaveLength(2);

		const helperPath = path.join(
			project.root,
			"scripts/lib/architecture-config.ts",
		);
		fs.appendFileSync(helperPath, "\n// cache invalidation marker\n");
		const afterHelperChange = runTurbo(
			"lint:architecture",
			"--filter=@wallpaperdb/example",
		);
		expect(
			afterHelperChange.status,
			afterHelperChange.stdout + afterHelperChange.stderr,
		).toBe(0);
		expect(afterHelperChange.stdout.match(/cache miss/g) ?? []).toHaveLength(2);
	},
);

test(
	"architecture workspace check rejects a deployable backend without opt-in",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		project.write("apps/example/Dockerfile", "FROM scratch\n");
		const missing = runWorkspaceCheck(project.root);
		expect(missing.status).toBe(1);
		expect(missing.stderr).toMatch(/example.*lint:architecture/);
		project.write(
			"apps/example/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example",
				scripts: {
					"lint:architecture": "wallpaperdb-check-architecture apps/example",
				},
			}),
		);
		expect(runWorkspaceCheck(project.root).status).toBe(0);
	},
);

test(
	"architecture workspace check discovers non-Dockerfile capability apps and ignores plain frontend apps",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		fs.rmSync(path.join(project.root, "apps/example/quality.config.json"));
		project.write(
			"apps/web/package.json",
			JSON.stringify({ name: "@wallpaperdb/web" }),
		);
		project.write("apps/web/src/main.ts", "export const app = true;\n");
		project.write(
			"apps/worker/src/capabilities/jobs/contract.ts",
			"export interface JobPort { readonly run: () => void }\n",
		);
		project.write(
			"apps/worker/src/capabilities/jobs/index.ts",
			"export type { JobPort } from './contract.js';\n",
		);
		project.write(
			"apps/worker/package.json",
			JSON.stringify({ name: "@wallpaperdb/worker" }),
		);
		const unconfigured = runWorkspaceCheck(project.root);
		expect(unconfigured.status).toBe(1);
		expect(unconfigured.stderr).toMatch(/worker.*quality\.config\.json/);

		project.write(
			"apps/worker/quality.config.json",
			JSON.stringify({ publicModules: [] }),
		);
		project.write(
			"apps/worker/package.json",
			JSON.stringify({
				name: "@wallpaperdb/worker",
				scripts: {
					"lint:architecture": "wallpaperdb-check-architecture apps/worker",
				},
			}),
		);
		const valid = runWorkspaceCheck(project.root);
		expect(valid.status, valid.stderr).toBe(0);
		expect(valid.stdout).toMatch(/1 backend application/);
	},
);

test(
	"architecture workspace check rejects misconfigured quality.config.json fields",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		project.write(
			"apps/example/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example",
				scripts: {
					"lint:architecture": "wallpaperdb-check-architecture apps/example",
				},
			}),
		);
		project.write(
			"apps/example/quality.config.json",
			JSON.stringify({ capabilities: ["jobs"] }),
		);
		const rejected = runWorkspaceCheck(project.root);
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toMatch(/example.*capabilities/);
		expect(rejected.stderr).toMatch(/example.*publicModules/);
	},
);

for (const invalidPath of [
	"adapters/..",
	"adapters/.",
	"adapters/nested/path",
	"capabilities/x",
]) {
	test(
		`architecture workspace check rejects invalid sharedAdapterModules entry ${invalidPath}`,
		serviceCompositionTests,
		(t) => {
			const project = fixture(t);
			project.write(
				"apps/example/package.json",
				JSON.stringify({
					name: "@wallpaperdb/example",
					scripts: {
						"lint:architecture": "wallpaperdb-check-architecture apps/example",
					},
				}),
			);
			project.write(
				"apps/example/quality.config.json",
				JSON.stringify({
					publicModules: [],
					sharedAdapterModules: [invalidPath],
				}),
			);
			const rejected = runWorkspaceCheck(project.root);
			expect(rejected.status).toBe(1);
			expect(rejected.stderr).toMatch(/example.*sharedAdapterModules/);
		},
	);
}

test(
	"architecture workspace check rejects non-Dockerfile app with quality.config.json missing lint:architecture",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		const rejected = runWorkspaceCheck(project.root);
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toMatch(/example.*lint:architecture/);
	},
);

function validGraph(
	project: Pick<ReturnType<typeof fixture>, "write" | "source">,
) {
	project.source(
		"capabilities/catalogue/contract.ts",
		"export type SearchQuery = string;\n",
	);
	project.source(
		"capabilities/catalogue/private.ts",
		"export const normalize = (value: string) => value.toLowerCase();\nexport const search = (value: string) => normalize(value);\n",
	);
	project.source(
		"capabilities/catalogue/index.ts",
		"export type { SearchQuery } from './contract.js';\nexport { search } from './private.js';\n",
	);
	project.source(
		"capabilities/projection/contract.ts",
		"export type ProjectionInput = string;\n",
	);
	project.source(
		"capabilities/projection/private.ts",
		"import { search } from '../catalogue/index.js';\nexport const project = (value: string) => search(value);\n",
	);
	project.source(
		"capabilities/projection/index.ts",
		"export type { ProjectionInput } from './contract.js';\nexport { project } from './private.js';\n",
	);
	project.source(
		"adapters/search/index.ts",
		"import { createHash } from 'node:crypto';\nexport const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex');\n",
	);
	project.source(
		"app.ts",
		"import { search } from './capabilities/catalogue/index.js';\nexport const query = search;\n",
	);
	project.write(
		"apps/example/test/catalogue.test.ts",
		"import { search } from '../src/capabilities/catalogue/index.js';\nsearch('value');\n",
	);
}

test(
	"architecture discovers capability directories without a names list",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t, {}, { publicModules: [] });
		project.source(
			"capabilities/ingestion/contract.ts",
			"export type UploadInput = string;\n",
		);
		project.source(
			"capabilities/ingestion/index.ts",
			"export type { UploadInput } from './contract.js';\nexport { upload } from './private.js';\n",
		);
		project.source(
			"capabilities/ingestion/private.ts",
			"export const normalize = (value: string) => value.trim();\nexport const upload = normalize;\n",
		);
		expect(project.run().status).toBe(0);
		project.source(
			"capabilities/ingestion/private.ts",
			"import { createHash } from 'node:crypto';\nexport const normalize = createHash;\n",
		);
		const rejected = project.run();
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toMatch(
			/ingestion depends on external technology node:crypto/,
		);
	},
);

test(
	"architecture requires an index entry for every capability directory",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t, {}, { publicModules: [] });
		project.source(
			"capabilities/ingestion/private.ts",
			"export const value = 1;\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/ingestion.*index\.ts/);
	},
);

test(
	"architecture accepts public capability calls, private collaborators and adapter technology",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		const result = project.run();
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(
			/public capability entries, inward dependencies and acyclicity verified/,
		);
	},
);

test(
	"architecture rejects another capability importing private implementation",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		project.source(
			"capabilities/projection/index.ts",
			"import { normalize } from '../catalogue/private.js';\nexport const project = normalize;\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/projection\/index\.ts:1: import capabilities\/catalogue through its index\.ts entry point/,
		);
	},
);

test(
	"architecture rejects private implementation imports from external tests",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		project.write(
			"apps/example/test/catalogue.test.ts",
			"import { normalize } from '../src/capabilities/catalogue/private.js';\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/test\/catalogue\.test\.ts:1: import capabilities\/catalogue through its index\.ts entry point/,
		);
	},
);

test(
	"architecture rejects vendor dependencies inside capabilities",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		project.source(
			"capabilities/catalogue/index.ts",
			"import { createHash } from 'node:crypto';\nexport const identity = createHash;\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/catalogue depends on external technology node:crypto/,
		);
	},
);

test(
	"architecture rejects outward application dependencies on adapters",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		project.source(
			"capabilities/catalogue/index.ts",
			"import { fingerprint } from '../../adapters/search/index.js';\nexport const search = fingerprint;\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/catalogue must not depend on adapters\/search\/index\.ts/,
		);
	},
);

function adapterIsolationFixture(t: TestContext & object) {
	const project = fixture(
		t,
		{},
		{
			publicModules: [
				"adapters/search",
				"adapters/billing",
				"adapters/database",
			],
			sharedAdapterModules: ["adapters/database"],
		},
	);
	validGraph(project);
	project.source(
		"adapters/database/internal.ts",
		"export const poolName = 'example';\n",
	);
	project.source(
		"adapters/database/index.ts",
		"import { poolName } from './internal.js';\nexport const queryDb = () => poolName;\n",
	);
	project.source(
		"adapters/search/query.ts",
		"export const normalizeSearch = (text: string) => text.trim();\n",
	);
	project.source(
		"adapters/search/index.ts",
		[
			"import { search } from '../../capabilities/catalogue/index.js';",
			"import { queryDb } from '../database/index.js';",
			"import { normalizeSearch } from './query.js';",
			"export const runSearch = (value: string) => queryDb() + ':' + search(normalizeSearch(value));",
		].join("\n"),
	);
	project.source(
		"adapters/billing/index.ts",
		[
			"import { queryDb } from '../database/index.js';",
			"export const charge = () => queryDb();",
		].join("\n"),
	);
	project.source(
		"app.ts",
		[
			"import { runSearch } from './adapters/search/index.js';",
			"import { charge } from './adapters/billing/index.js';",
			"export const start = () => [runSearch('x'), charge()];",
		].join("\n"),
	);
	return project;
}

test(
	"architecture allows intra-adapter imports, port imports, composition wiring, and declared sharedAdapterModules entry points",
	serviceCompositionTests,
	(t) => {
		const project = adapterIsolationFixture(t);
		const valid = project.run();
		expect(valid.status, valid.stderr).toBe(0);
	},
);

test(
	"architecture rejects direct static and dynamic imports between driven adapters",
	serviceCompositionTests,
	(t) => {
		const project = adapterIsolationFixture(t);
		project.source(
			"adapters/search/index.ts",
			[
				"import { charge } from '../billing/index.js';",
				"export const runSearch = () => [charge(), import('../billing/index.js')];",
			].join("\n"),
		);
		const directCross = project.run();
		expect(directCross.status).toBe(1);
		expect(directCross.stderr).toMatch(
			/adapters\/search\/index\.ts:1:.*driven adapter adapters\/search must not import adapters\/billing directly/,
		);
		expect(directCross.stderr).toMatch(
			/adapters\/search\/index\.ts:2:.*driven adapter adapters\/search must not import adapters\/billing directly/,
		);
	},
);

test(
	"architecture rejects driven-adapter imports of undeclared top-level adapter files and private shared-adapter internals",
	serviceCompositionTests,
	(t) => {
		const project = adapterIsolationFixture(t);
		project.source(
			"adapters/helper.ts",
			"export const sharedHelper = () => 'helper';\n",
		);
		project.source(
			"adapters/search/index.ts",
			[
				"import { sharedHelper } from '../helper.js';",
				"import { poolName } from '../database/internal.js';",
				"export const runSearch = () => sharedHelper() + poolName;",
			].join("\n"),
		);
		const rejected = project.run();
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toMatch(
			/adapters\/search\/index\.ts:1:.*driven adapter adapters\/search must not import adapters\/helper\.ts directly/,
		);
		expect(rejected.stderr).toMatch(
			/adapters\/search\/index\.ts:2: import adapters\/database through its index\.ts entry point/,
		);
	},
);

test(
	"architecture rejects shared adapter modules importing regular driven adapters",
	serviceCompositionTests,
	(t) => {
		const project = adapterIsolationFixture(t);
		project.source(
			"adapters/database/index.ts",
			"import { charge } from '../billing/index.js';\nexport const queryDb = charge;\n",
		);
		const reverseSharedImport = project.run();
		expect(reverseSharedImport.status).toBe(1);
		expect(reverseSharedImport.stderr).toMatch(
			/adapters\/database\/index\.ts:1:.*driven adapter adapters\/database must not import adapters\/billing directly/,
		);
	},
);

test(
	"architecture rejects sharedAdapterModules entries missing their index.ts entry point",
	serviceCompositionTests,
	(t) => {
		const project = adapterIsolationFixture(t);
		project.write(
			"apps/example/quality.config.json",
			JSON.stringify({
				publicModules: [
					"adapters/search",
					"adapters/billing",
					"adapters/database",
				],
				sharedAdapterModules: ["adapters/database", "adapters/missing"],
			}),
		);
		const missingShared = project.run();
		expect(missingShared.status).toBe(1);
		expect(missingShared.stderr).toMatch(
			/shared adapter module adapters\/missing requires src\/adapters\/missing\/index\.ts/,
		);
	},
);

for (const invalidPath of ["adapters/..", "adapters/."]) {
	test(
		`architecture rejects path-traversal sharedAdapterModules entry ${invalidPath}`,
		serviceCompositionTests,
		(t) => {
			const project = adapterIsolationFixture(t);
			project.source("index.ts", "export const root = true;\n");
			project.write(
				"apps/example/quality.config.json",
				JSON.stringify({
					publicModules: ["adapters/database"],
					sharedAdapterModules: [invalidPath],
				}),
			);
			const rejected = project.run();
			expect(rejected.status).toBe(1);
			expect(rejected.stderr).toMatch(/sharedAdapterModules/);
		},
	);
}

test(
	"architecture accepts deliberate named re-exports and rejects wildcard exports",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		project.source(
			"capabilities/catalogue/index.ts",
			"export { normalize } from './private.js';\n",
		);
		expect(project.run().status).toBe(0);
		project.source(
			"capabilities/catalogue/index.ts",
			"export * from './private.js';\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/capability entry point must use explicit named exports/,
		);
	},
);

test(
	"architecture rejects behavior in capability entries",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		project.source(
			"capabilities/catalogue/index.ts",
			"export function normalize(value: string) { return value.trim(); }\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/capability entry point must declare the contract, not implement behavior/,
		);
	},
);

function contractPlacementFixture(t: TestContext & object) {
	const project = fixture(t);
	project.source(
		"capabilities/catalogue/contract.ts",
		[
			"import { Context, Data } from 'effect';",
			"export interface CataloguePort { readonly find: (id: string) => string; }",
			"export const Catalogue = Context.Service<CataloguePort>('wallpaperdb.example.Catalogue');",
			"export class CatalogueUnavailable extends Data.TaggedError('CatalogueUnavailable')<{ readonly cause: unknown }> {}",
		].join("\n"),
	);
	project.source(
		"capabilities/catalogue/contract/query.ts",
		"export type CatalogueQuery = { readonly text: string };\n",
	);
	project.source(
		"capabilities/catalogue/implementation.ts",
		[
			"import { Data, Effect, Layer } from 'effect';",
			"import { Catalogue } from './contract.js';",
			"class InternalParsingError extends Data.TaggedError('InternalParsingError')<{ readonly message: string }> {}",
			"export const catalogueLayer = Layer.effect(Catalogue, Effect.gen(function* () { class LocalRetryError extends Data.TaggedError('LocalRetryError')<{}> {} void LocalRetryError; return { find: (id: string) => id }; }));",
			"export function normalizeQuery(text: string) { if (!text) throw new InternalParsingError({ message: 'empty' }); return text.trim(); }",
		].join("\n"),
	);
	project.source(
		"capabilities/catalogue/index.ts",
		[
			"export { Catalogue, CatalogueUnavailable, type CataloguePort } from './contract.js';",
			"export type { CatalogueQuery } from './contract/query.js';",
			"export { catalogueLayer, normalizeQuery } from './implementation.js';",
		].join("\n"),
	);
	return project;
}

test(
	"architecture allows public contract declarations in contract modules and private tagged errors inside exported layers",
	serviceCompositionTests,
	(t) => {
		const project = contractPlacementFixture(t);
		const valid = project.run();
		expect(valid.status, valid.stderr).toBe(0);
	},
);

test(
	"architecture rejects inline contract declarations in capability index.ts",
	serviceCompositionTests,
	(t) => {
		const inlineProject = contractPlacementFixture(t);
		inlineProject.source(
			"capabilities/catalogue/index.ts",
			[
				"import { Context, Data } from 'effect';",
				"export interface InlinePort { readonly ok: boolean }",
				"export const InlineKey = Context.Service<InlinePort>('wallpaperdb.example.Inline');",
				"export class InlineError extends Data.TaggedError('InlineError')<{}> {}",
			].join("\n"),
		);
		const inlineDeclared = inlineProject.run();
		expect(inlineDeclared.status).toBe(1);
		expect(inlineDeclared.stderr).toMatch(
			/capabilities\/catalogue\/index\.ts:2:.*contract\.ts/,
		);
		expect(inlineDeclared.stderr).toMatch(
			/capabilities\/catalogue\/index\.ts:3:.*contract\.ts/,
		);
		expect(inlineDeclared.stderr).toMatch(
			/capabilities\/catalogue\/index\.ts:4:.*contract\.ts/,
		);
	},
);

test(
	"architecture rejects type wildcard exports in capability index.ts",
	serviceCompositionTests,
	(t) => {
		const wildcardProject = contractPlacementFixture(t);
		wildcardProject.source(
			"capabilities/catalogue/index.ts",
			"export type * from './contract.js';\n",
		);
		const wildcardType = wildcardProject.run();
		expect(wildcardType.status).toBe(1);
		expect(wildcardType.stderr).toMatch(
			/capability entry point must use explicit named exports/,
		);
	},
);

test(
	"architecture rejects split import and specifier-less export indirection in capability index.ts",
	serviceCompositionTests,
	(t) => {
		const splitProject = contractPlacementFixture(t);
		splitProject.source(
			"capabilities/catalogue/implementation.ts",
			[
				"import { Data } from 'effect';",
				"export interface MisplacedPort { readonly ok: boolean }",
				"export class MisplacedError extends Data.TaggedError('MisplacedError')<{}> {}",
			].join("\n"),
		);
		splitProject.source(
			"capabilities/catalogue/index.ts",
			[
				"import { MisplacedError, type MisplacedPort } from './implementation.js';",
				"export { MisplacedError, type MisplacedPort };",
			].join("\n"),
		);
		const splitReexport = splitProject.run();
		expect(splitReexport.status).toBe(1);
		expect(splitReexport.stderr).toMatch(
			/capabilities\/catalogue\/index\.ts:1:.*direct named re-exports/,
		);
		expect(splitReexport.stderr).toMatch(
			/capabilities\/catalogue\/index\.ts:2:.*direct named re-exports/,
		);
	},
);

test(
	"architecture rejects misplaced public contracts in implementation files including merged, hoisted, aliased, and wildcard exports",
	serviceCompositionTests,
	(t) => {
		const project = contractPlacementFixture(t);
		project.source(
			"capabilities/catalogue/errors.ts",
			[
				"import { Data } from 'effect';",
				"export class StarError extends Data.TaggedError('StarError')<{}> {}",
			].join("\n"),
		);
		project.source(
			"capabilities/catalogue/implementation.ts",
			[
				"import { Context, Data } from 'effect';",
				"export interface MisplacedPort { readonly ok: boolean }",
				"export type MisplacedQuery = string;",
				"export const MisplacedKey = Context.Service<MisplacedPort>('wallpaperdb.example.Misplaced');",
				"export class MisplacedError extends Data.TaggedError('MisplacedError')<{}> {}",
				"export const MergedFilter = { defaultLimit: 10 };",
				"export type MergedFilter = { readonly defaultLimit: number };",
				"export { HoistedError };",
				"class HoistedError extends Data.TaggedError('HoistedError')<{}> {}",
				"class HiddenError extends Data.TaggedError('HiddenError')<{}> {}",
				"export { HiddenError as AliasedError };",
				"export * from './errors.js';",
			].join("\n"),
		);
		project.source(
			"capabilities/catalogue/index.ts",
			[
				"export { MisplacedKey, MisplacedError, MergedFilter, HoistedError, AliasedError, StarError, type MisplacedPort } from './implementation.js';",
				"export type { MisplacedQuery } from './implementation.js';",
			].join("\n"),
		);
		const misplaced = project.run();
		expect(misplaced.status).toBe(1);
		expect(misplaced.stderr).toMatch(/MisplacedKey.*contract\.ts/);
		expect(misplaced.stderr).toMatch(/MisplacedError.*contract\.ts/);
		expect(misplaced.stderr).toMatch(/MergedFilter.*contract\.ts/);
		expect(misplaced.stderr).toMatch(/HoistedError.*contract\.ts/);
		expect(misplaced.stderr).toMatch(/AliasedError.*contract\.ts/);
		expect(misplaced.stderr).toMatch(/StarError.*contract\.ts/);
		expect(misplaced.stderr).toMatch(/MisplacedPort.*contract\.ts/);
		expect(misplaced.stderr).toMatch(/MisplacedQuery.*contract\.ts/);
	},
);

test(
	"architecture rejects standalone exported service keys in implementation files including specifier-less exports",
	serviceCompositionTests,
	(t) => {
		const standaloneKeyProject = contractPlacementFixture(t);
		standaloneKeyProject.source(
			"capabilities/catalogue/implementation.ts",
			[
				"import { Context } from 'effect';",
				"export const InlineHiddenService = Context.Service<{ readonly ok: boolean }>('wallpaperdb.example.InlineHidden');",
				"const DeferredHiddenService = Context.Service<{ readonly ok: boolean }>('wallpaperdb.example.DeferredHidden');",
				"export { DeferredHiddenService };",
				"export function normalizeQuery(text: string) { return text.trim(); }",
			].join("\n"),
		);
		standaloneKeyProject.source(
			"capabilities/catalogue/index.ts",
			"export { normalizeQuery } from './implementation.js';\n",
		);
		const standaloneKey = standaloneKeyProject.run();
		expect(standaloneKey.status).toBe(1);
		expect(standaloneKey.stderr).toMatch(
			/capabilities\/catalogue\/implementation\.ts:2: capability service key must reside in contract\.ts rather than implementation\.ts/,
		);
		expect(standaloneKey.stderr).toMatch(
			/capabilities\/catalogue\/implementation\.ts:4: capability service key must reside in contract\.ts rather than implementation\.ts/,
		);
	},
);

test(
	"architecture rejects capability contract modules importing implementation files",
	serviceCompositionTests,
	(t) => {
		const leakedProject = contractPlacementFixture(t);
		leakedProject.source(
			"capabilities/catalogue/implementation.ts",
			"export interface Hidden { readonly value: string }\n",
		);
		leakedProject.source(
			"capabilities/catalogue/contract.ts",
			"import type { Hidden } from './implementation.js';\nexport type Leaked = Hidden;\n",
		);
		leakedProject.source(
			"capabilities/catalogue/index.ts",
			"export type { Leaked } from './contract.js';\n",
		);
		const leaked = leakedProject.run();
		expect(leaked.status).toBe(1);
		expect(leaked.stderr).toMatch(
			/capabilities\/catalogue\/contract\.ts:1:.*contract module must not depend on implementation/,
		);
	},
);

test(
	"architecture requires a contract.ts module for every capability directory",
	serviceCompositionTests,
	(t) => {
		const missingProject = contractPlacementFixture(t);
		fs.rmSync(
			path.join(
				missingProject.root,
				"apps/example/src/capabilities/catalogue/contract.ts",
			),
		);
		missingProject.source(
			"capabilities/catalogue/index.ts",
			"export { normalizeQuery } from './implementation.js';\n",
		);
		missingProject.source(
			"capabilities/catalogue/implementation.ts",
			"export function normalizeQuery(text: string) { return text.trim(); }\n",
		);
		const missingContract = missingProject.run();
		expect(missingContract.status).toBe(1);
		expect(missingContract.stderr).toMatch(/catalogue.*contract\.ts/);
	},
);

test(
	"architecture checks literal dynamic imports against entry points",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		project.source(
			"app.ts",
			"export const load = () => import('./capabilities/catalogue/private.js');\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/import capabilities\/catalogue through its index\.ts entry point/,
		);
	},
);

test(
	"architecture reports dependency cycles including private collaborators",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		project.source(
			"capabilities/catalogue/index.ts",
			"import { first } from './first.js';\nexport const search = first;\n",
		);
		project.source(
			"capabilities/catalogue/first.ts",
			"import { second } from './second.js';\nexport const first = () => second();\n",
		);
		project.source(
			"capabilities/catalogue/second.ts",
			"import { first } from './first.js';\nexport const second = () => first();\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/Dependency cycle: .*catalogue\/first\.ts.*catalogue\/second\.ts.*catalogue\/first\.ts/,
		);
	},
);

test(
	"architecture rejects container injection even in adapters",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		project.source(
			"adapters/search/index.ts",
			"import { container } from 'tsyringe';\nexport const resolve = container.resolve;\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/example uses Effect service layers; remove tsyringe/,
		);
	},
);

test(
	"architecture rejects Symbol.for service tokens in backend source while allowing Effect service keys and other Symbol APIs",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t);
		validGraph(project);
		// Valid closely related cases: Context.Service, Symbol(), Symbol.iterator, and comments/strings mentioning Symbol.for
		project.source(
			"adapters/search/index.ts",
			[
				"// Avoid Symbol.for tokens; use colocated Effect Context.Service keys",
				"const note = 'Symbol.for is forbidden as a token';",
				"const localSymbol = Symbol('local');",
				"const iterable = { [Symbol.iterator]: function* () { yield localSymbol; } };",
				"export const metadata = { note, iterable };",
			].join("\n"),
		);
		const valid = project.run();
		expect(valid.status, valid.stderr).toBe(0);

		// Defect cases: Symbol.for, Symbol['for'], and globalThis.Symbol.for
		project.source(
			"capabilities/catalogue/private.ts",
			[
				"export const TOKEN = Symbol.for('wallpaperdb.example.Catalogue');",
				"export const normalize = (value: string) => value.toLowerCase();",
			].join("\n"),
		);
		project.source(
			"adapters/search/index.ts",
			[
				"export const ALT = Symbol['for']('wallpaperdb.example.Search');",
				"export const GLOBAL = globalThis.Symbol.for('wallpaperdb.example.Global');",
			].join("\n"),
		);
		const rejected = project.run();
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toMatch(
			/capabilities\/catalogue\/private\.ts:1:.*Symbol\.for.*Context\.Service/,
		);
		expect(rejected.stderr).toMatch(
			/adapters\/search\/index\.ts:1:.*Symbol\.for.*Context\.Service/,
		);
		expect(rejected.stderr).toMatch(
			/adapters\/search\/index\.ts:2:.*Symbol\.for.*Context\.Service/,
		);
	},
);

for (const [name, directory, specifier] of [
	[
		"application",
		"apps/other",
		"../../example/src/capabilities/catalogue/index.js",
	],
	["shared package", "packages/other", "@wallpaperdb/example/catalogue"],
]) {
	test(
		`architecture rejects ${name} bypassing the deployed example contract`,
		serviceCompositionTests,
		(t) => {
			const project = fixture(t);
			validGraph(project);
			project.write(
				`${directory}/src/index.ts`,
				`import { search } from '${specifier}';\n`,
			);
			const result = project.run();
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(
				/another workspace must communicate with the example through its external contracts/,
			);
		},
	);
}

for (const directory of ["test", "scripts"]) {
	test(
		`architecture rejects another workspace ${directory} importing a deployable application`,
		serviceCompositionTests,
		(t) => {
			const project = fixture(t);
			validGraph(project);
			project.write(
				`packages/other/${directory}/bypass.ts`,
				"import { search } from '@wallpaperdb/example/catalogue';\n",
			);
			const result = project.run();
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(
				/packages\/other\/(test|scripts)\/bypass\.ts: another workspace must communicate with the example/,
			);
		},
	);
}

test(
	"architecture permits an explicitly authorized shared policy only in its consuming capability",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t, {
			catalogue: ["@wallpaperdb/profile-markdown"],
		});
		project.source(
			"capabilities/catalogue/contract.ts",
			"export type MarkdownInput = string;\n",
		);
		project.source(
			"capabilities/catalogue/private.ts",
			"import { validateProfileMarkdown } from '@wallpaperdb/profile-markdown';\nexport const validate = validateProfileMarkdown;\n",
		);
		project.source(
			"capabilities/catalogue/index.ts",
			"export type { MarkdownInput } from './contract.js';\nexport { validate } from './private.js';\n",
		);
		expect(project.run().status).toBe(0);
		project.source(
			"capabilities/projection/contract.ts",
			"export type ProjectionInput = string;\n",
		);
		project.source(
			"capabilities/projection/private.ts",
			"import { validateProfileMarkdown } from '@wallpaperdb/profile-markdown';\nexport const validate = validateProfileMarkdown;\n",
		);
		project.source(
			"capabilities/projection/index.ts",
			"export type { ProjectionInput } from './contract.js';\nexport { validate } from './private.js';\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/projection depends on external technology @wallpaperdb\/profile-markdown/,
		);
	},
);

test(
	"architecture shared-policy exception does not allow vendor dependencies or package subpaths",
	serviceCompositionTests,
	(t) => {
		const project = fixture(t, {
			catalogue: ["@wallpaperdb/profile-markdown"],
		});
		project.source(
			"capabilities/catalogue/index.ts",
			"import { createHash } from 'node:crypto';\nimport { hidden } from '@wallpaperdb/profile-markdown/private';\nexport const value = [createHash, hidden];\n",
		);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/catalogue depends on external technology node:crypto/,
		);
		expect(result.stderr).toMatch(
			/catalogue depends on external technology @wallpaperdb\/profile-markdown\/private/,
		);
	},
);
