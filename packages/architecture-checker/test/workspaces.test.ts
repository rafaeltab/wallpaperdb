import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { fixture, validGraph } from "./helpers/fixtures.ts";
import { sharedPackageFixture } from "./helpers/packages.ts";
import { packageInterfaceTests } from "./helpers/tags.ts";
import { checkScript } from "../src/config.ts";

test(
	"architecture workspace check rejects a deployable backend without opt-in",
	packageInterfaceTests,
	(t) => {
		const project = fixture(t);
		project.write("apps/example/Dockerfile", "FROM scratch\n");
		const missing = project.runWorkspaces();
		expect(missing.status).toBe(1);
		expect(missing.stderr).toMatch(/example.*lint:architecture/);
		project.write(
			"apps/example/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example",
				scripts: {
					"lint:architecture": checkScript,
				},
			}),
		);
		expect(project.runWorkspaces().status).toBe(0);
	},
);

test(
	"architecture workspace check discovers non-Dockerfile capability apps and ignores plain frontend apps",
	packageInterfaceTests,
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
		const unconfigured = project.runWorkspaces();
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
					"lint:architecture": checkScript,
				},
			}),
		);
		const valid = project.runWorkspaces();
		expect(valid.status, valid.stderr).toBe(0);
		expect(valid.stdout).toMatch(/1 backend application/);
	},
);

test(
	"architecture workspace check rejects misconfigured quality.config.json fields",
	packageInterfaceTests,
	(t) => {
		const project = fixture(t);
		project.write(
			"apps/example/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example",
				scripts: {
					"lint:architecture": checkScript,
				},
			}),
		);
		project.write(
			"apps/example/quality.config.json",
			JSON.stringify({ capabilities: ["jobs"] }),
		);
		const rejected = project.runWorkspaces();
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
		packageInterfaceTests,
		(t) => {
			const project = fixture(t);
			project.write(
				"apps/example/package.json",
				JSON.stringify({
					name: "@wallpaperdb/example",
					scripts: {
						"lint:architecture": checkScript,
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
			const rejected = project.runWorkspaces();
			expect(rejected.status).toBe(1);
			expect(rejected.stderr).toMatch(/example.*sharedAdapterModules/);
		},
	);
}

test(
	"architecture workspace check rejects non-Dockerfile app with quality.config.json missing lint:architecture",
	packageInterfaceTests,
	(t) => {
		const project = fixture(t);
		const rejected = project.runWorkspaces();
		expect(rejected.status).toBe(1);
		expect(rejected.stderr).toMatch(/example.*lint:architecture/);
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
		`architecture workspace check rejects ${name} bypassing the deployed example contract`,
		packageInterfaceTests,
		(t) => {
			const project = fixture(t);
			project.optIn();
			validGraph(project);
			project.write(
				`${directory}/src/index.ts`,
				`import { search } from '${specifier}';\n`,
			);
			const result = project.runWorkspaces();
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(
				/another workspace must communicate with the example through its external contracts/,
			);
		},
	);
}

for (const directory of ["test", "scripts"]) {
	test(
		`architecture workspace check rejects another workspace ${directory} importing a deployable application`,
		packageInterfaceTests,
		(t) => {
			const project = fixture(t);
			project.optIn();
			validGraph(project);
			project.write(
				`packages/other/${directory}/bypass.ts`,
				"import { search } from '@wallpaperdb/example/catalogue';\n",
			);
			const result = project.runWorkspaces();
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(
				/packages\/other\/(test|scripts)\/bypass\.ts: another workspace must communicate with the example/,
			);
		},
	);
}

test(
	"architecture workspace check discovers a delegating composition root but ignores applications that only consume capability contracts",
	packageInterfaceTests,
	(t) => {
		const project = sharedPackageFixture(t);
		project.write(
			"packages/example-capabilities/src/capabilities/catalogue/index.ts",
			"export type { Item } from './contract.js';\n",
		);
		project.write(
			"packages/example-adapter/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example-adapter",
				type: "module",
				peerDependencies: { "@wallpaperdb/example-capabilities": "*" },
			}),
		);
		project.write(
			"apps/consumer/package.json",
			JSON.stringify({
				name: "@wallpaperdb/consumer",
				type: "module",
				dependencies: { "@wallpaperdb/example-capabilities": "workspace:*" },
			}),
		);
		project.write(
			"apps/consumer/src/view.ts",
			"export type { Item } from '@wallpaperdb/example-capabilities/catalogue';\n",
		);
		expect(project.runWorkspaces().status).toBe(0);
		fs.rmSync(path.join(project.root, "apps/example/quality.config.json"));
		project.write(
			"apps/example/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example",
				type: "module",
				dependencies: {
					"@wallpaperdb/example-capabilities": "workspace:*",
					"@wallpaperdb/example-adapter": "workspace:*",
				},
			}),
		);
		const result = project.runWorkspaces();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/example: backend application requires package\.json and quality\.config\.json/,
		);
		expect(result.stderr).not.toMatch(/consumer/);
	},
);

for (const [label, importer, specifier] of [
	["package name", "packages/shared/src/index.ts", "@wallpaperdb/web"],
	[
		"package subpath",
		"packages/shared/src/index.ts",
		"@wallpaperdb/web/components/App",
	],
	[
		"relative path",
		"packages/shared/src/index.ts",
		"../../../apps/web/src/main.js",
	],
	["another app", "apps/other/src/index.ts", "@wallpaperdb/web"],
]) {
	test(
		`architecture workspace check rejects importing a non-backend app via ${label}`,
		packageInterfaceTests,
		(t) => {
			const project = fixture(t);
			project.optIn();
			validGraph(project);
			project.write(
				"apps/web/package.json",
				JSON.stringify({ name: "@wallpaperdb/web", type: "module" }),
			);
			project.write("apps/web/src/main.ts", "export const app = true;\n");
			project.write(
				importer,
				`import { app } from '${specifier}';\nvoid app;\n`,
			);
			const result = project.runWorkspaces();
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(
				new RegExp(
					`${importer}: another workspace must communicate with the web through its external contracts`,
				),
			);
		},
	);
}

test(
	"the application check ignores other workspaces, so their edits cannot change its result",
	packageInterfaceTests,
	(t) => {
		const project = fixture(t);
		project.optIn();
		validGraph(project);
		project.write(
			"packages/other/src/index.ts",
			"import { search } from '@wallpaperdb/example/catalogue';\n",
		);
		const application = project.run();
		expect(application.status, application.stderr).toBe(0);
		expect(project.runWorkspaces().stderr).toMatch(
			/packages\/other\/src\/index\.ts: another workspace must communicate with the example/,
		);
	},
);
