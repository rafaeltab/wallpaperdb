
import { expect, test } from "vitest";
import { sharedPackageFixture } from "./helpers/packages.ts";
import { serviceCompositionTests } from "./helpers/tags.ts";

test(
	"architecture checks shared capability packages in isolation while workspace check rejects cross-workspace bypasses",
	serviceCompositionTests,
	(t) => {
		const project = sharedPackageFixture(t);
		project.write(
			"packages/example-capabilities/src/capabilities/catalogue/private.ts",
			"export const normalize = (value: string) => value.trim();\n",
		);
		project.write(
			"packages/example-capabilities/src/capabilities/catalogue/index.ts",
			"export { normalize } from './private.js';\n",
		);
		project.write(
			"apps/example/src/adapters/search/index.ts",
			"import { normalize } from '@wallpaperdb/example-capabilities/catalogue';\nexport const search = normalize;\n",
		);
		expect(project.run("packages/example-capabilities").status).toBe(0);
		expect(project.run("apps/example").status).toBe(0);
		expect(project.runWorkspaces().status).toBe(0);

		project.write(
			"packages/other/src/index.ts",
			"import { normalize } from '../../../packages/example-capabilities/src/capabilities/catalogue/private.js';\nexport const leaked = normalize;\n",
		);
		// Package-local check remains isolated from edits in other workspaces.
		expect(project.run("packages/example-capabilities").status).toBe(0);
		// Workspace check catches the relative-path escape from another workspace.
		const workspaceRelativeBypass = project.runWorkspaces();
		expect(workspaceRelativeBypass.status).toBe(1);
		expect(workspaceRelativeBypass.stderr).toMatch(/declared package exports/);

		project.write(
			"apps/example/src/adapters/search/index.ts",
			"import { normalize } from '../../../../../packages/example-capabilities/src/capabilities/catalogue/private.js';\nexport const search = normalize;\n",
		);
		const appRelativeBypass = project.run("apps/example");
		expect(appRelativeBypass.status).toBe(1);
		expect(appRelativeBypass.stderr).toMatch(/declared package exports/);

		project.write(
			"packages/other/src/index.ts",
			"import { normalize } from '@wallpaperdb/example-capabilities/src/capabilities/catalogue/private.js';\nexport const leaked = normalize;\n",
		);
		project.write(
			"apps/example/src/adapters/search/index.ts",
			"import { normalize } from '@wallpaperdb/example-capabilities/src/capabilities/catalogue/private.js';\nexport const search = normalize;\n",
		);
		const workspaceSubpathBypass = project.runWorkspaces();
		expect(workspaceSubpathBypass.status).toBe(1);
		expect(workspaceSubpathBypass.stderr).toMatch(/undeclared subpath/);
		const appSubpathBypass = project.run("apps/example");
		expect(appSubpathBypass.status).toBe(1);
		expect(appSubpathBypass.stderr).toMatch(/undeclared subpath/);
	},
);

test(
	"architecture rejects private capability files and wildcards in shared capability package exports",
	serviceCompositionTests,
	(t) => {
		const project = sharedPackageFixture(t, {
			exports: {
				"./catalogue": {
					types: "./src/capabilities/catalogue/index.ts",
					import: "./dist/src/capabilities/catalogue/index.js",
				},
				"./catalogue-private": {
					types: "./src/capabilities/catalogue/private.ts",
					import: {
						default: "./dist/src/capabilities/catalogue/stages.js",
					},
				},
				"./catalogue/*": "./src/capabilities/catalogue/*.ts",
				"./*": "./src/*",
			},
		});
		project.write(
			"packages/example-capabilities/src/capabilities/catalogue/private.ts",
			"export const normalize = (value: string) => value.trim();\n",
		);
		project.write(
			"packages/example-capabilities/src/capabilities/catalogue/index.ts",
			"export { normalize } from './private.js';\n",
		);
		const result = project.run("packages/example-capabilities");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/catalogue-private.*private\.ts/);
		expect(result.stderr).toMatch(/catalogue-private.*stages\.js/);
		expect(result.stderr).toMatch(/catalogue\/\*.*wildcards/);
		expect(result.stderr).toMatch(/\.\/\*.*wildcards/);
	},
);

test(
	"architecture rejects null-restricted subpaths, supports root conditional exports, and rejects exact-directory relative imports",
	serviceCompositionTests,
	(t) => {
		const restricted = sharedPackageFixture(t, {
			exports: {
				"./catalogue": {
					types: "./src/capabilities/catalogue/index.ts",
					import: "./dist/src/capabilities/catalogue/index.js",
				},
				"./private": null,
			},
		});
		restricted.write(
			"packages/example-capabilities/src/capabilities/catalogue/index.ts",
			"export type { Item } from './contract.js';\n",
		);
		restricted.write(
			"apps/example/src/app.ts",
			"import '@wallpaperdb/example-capabilities/private';\n",
		);
		expect(restricted.run("packages/example-capabilities").status).toBe(0);
		const appNullRestricted = restricted.run("apps/example");
		expect(appNullRestricted.status).toBe(1);
		expect(appNullRestricted.stderr).toMatch(/undeclared subpath/);
		const workspaceNullRestricted = restricted.runWorkspaces();
		expect(workspaceNullRestricted.status).toBe(1);
		expect(workspaceNullRestricted.stderr).toMatch(/undeclared subpath/);

		// Exact-directory relative import into the shared capability package is rejected.
		restricted.write(
			"apps/example/src/app.ts",
			"import '../../../packages/example-capabilities';\n",
		);
		const appExactDir = restricted.run("apps/example");
		expect(appExactDir.status).toBe(1);
		expect(appExactDir.stderr).toMatch(/declared package exports/);
		const workspaceExactDir = restricted.runWorkspaces();
		expect(workspaceExactDir.status).toBe(1);
		expect(workspaceExactDir.stderr).toMatch(/declared package exports/);

		// Root-level conditional exports allow bare package specifier and reject subpaths.
		const rootConditional = sharedPackageFixture(t, {
			exports: {
				types: "./src/capabilities/catalogue/index.ts",
				import: "./dist/src/capabilities/catalogue/index.js",
			},
		});
		rootConditional.write(
			"packages/example-capabilities/src/capabilities/catalogue/index.ts",
			"export type { Item } from './contract.js';\n",
		);
		rootConditional.write(
			"apps/example/src/app.ts",
			"import '@wallpaperdb/example-capabilities';\n",
		);
		expect(rootConditional.run("apps/example").status).toBe(0);
		expect(rootConditional.runWorkspaces().status).toBe(0);
		rootConditional.write(
			"apps/example/src/app.ts",
			"import '@wallpaperdb/example-capabilities/catalogue';\n",
		);
		const rootCondSubpath = rootConditional.run("apps/example");
		expect(rootCondSubpath.status).toBe(1);
		expect(rootCondSubpath.stderr).toMatch(/undeclared subpath/);
	},
);

test(
	"architecture enforces capabilitiesPackage linkage, publicModules, and workspace opt-in",
	serviceCompositionTests,
	(t) => {
		const project = sharedPackageFixture(t);
		project.write(
			"packages/example-capabilities/src/capabilities/catalogue/index.ts",
			"export type { Item } from './contract.js';\n",
		);
		project.write(
			"apps/example/src/adapters/search/private.ts",
			"export const helper = () => 1;\n",
		);
		project.write(
			"apps/example/src/adapters/search/index.ts",
			"export { helper } from './private.js';\n",
		);
		project.write(
			"apps/example/src/app.ts",
			"import { helper } from './adapters/search/private.js';\nexport const run = helper;\n",
		);
		const privateAdapter = project.run("apps/example");
		expect(privateAdapter.status).toBe(1);
		expect(privateAdapter.stderr).toMatch(
			/import adapters\/search through its index\.ts entry point/,
		);

		project.write(
			"apps/example/src/app.ts",
			"import { helper } from './adapters/search/index.js';\nexport const run = helper;\n",
		);
		project.write(
			"packages/example-capabilities/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example-capabilities",
				type: "module",
				exports: {},
				scripts: {},
			}),
		);
		const missingOptIn = project.run("apps/example");
		expect(missingOptIn.status).toBe(1);
		expect(missingOptIn.stderr).toMatch(/lint:architecture/);

		const workspaces = project.runWorkspaces();
		expect(workspaces.status).toBe(1);
		expect(workspaces.stderr).toMatch(
			/example-capabilities.*lint:architecture/,
		);
	},
);
