import { expect, test } from "vitest";
import { delegatedLayoutFixture } from "./helpers/packages.ts";
import { serviceCompositionTests } from "./helpers/tags.ts";

test(
	"architecture accepts delegated adapter packages that use capability ports, shared adapter packages and other libraries",
	serviceCompositionTests,
	(t) => {
		const project = delegatedLayoutFixture(t);
		project.write(
			"packages/example-adapter-a/src/private.ts",
			"import { adapter } from './index.js';\nexport const local = adapter;\nexport const token = Symbol('local');\n",
		);
		const result = project.run("apps/example");
		expect(result.status, result.stderr).toBe(0);
	},
);

test(
	"architecture rejects static, dynamic, type and relative imports between delegated adapter packages",
	serviceCompositionTests,
	(t) => {
		const project = delegatedLayoutFixture(t);
		project.write(
			"packages/example-adapter-a/src/cross.ts",
			[
				"import { adapter } from '@wallpaperdb/example-adapter-b';",
				"export const lazy = () => import('@wallpaperdb/example-adapter-b/private');",
				"export type Other = import('@wallpaperdb/example-adapter-b').Other;",
				"export { adapter as relative } from '../../example-adapter-b/src/index.js';",
				"export const used = adapter;",
				"",
			].join("\n"),
		);
		const result = project.run("apps/example");
		expect(result.status).toBe(1);
		const crossings = result.stderr.match(
			/packages\/example-adapter-a\/src\/cross\.ts:\d+: driven adapter package @wallpaperdb\/example-adapter-a must not import adapter package @wallpaperdb\/example-adapter-b directly/g,
		);
		expect(crossings, result.stderr).toHaveLength(4);
	},
);

test(
	"architecture rejects shared adapter packages importing driven adapter packages",
	serviceCompositionTests,
	(t) => {
		const project = delegatedLayoutFixture(t);
		project.write(
			"packages/example-platform/src/reverse.ts",
			"export { adapter } from '@wallpaperdb/example-adapter-a';\n",
		);
		const result = project.run("apps/example");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/example-platform\/src\/reverse\.ts:1: shared adapter package @wallpaperdb\/example-platform must not import adapter package @wallpaperdb\/example-adapter-a/,
		);
	},
);

test(
	"architecture rejects Symbol.for in delegated adapter and shared adapter packages",
	serviceCompositionTests,
	(t) => {
		const project = delegatedLayoutFixture(t);
		project.write(
			"packages/example-adapter-b/src/token.ts",
			"export const token = Symbol.for('example');\n",
		);
		project.write(
			"packages/example-platform/src/token.ts",
			"export const token = globalThis.Symbol['for']('example');\n",
		);
		const result = project.run("apps/example");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/example-adapter-b\/src\/token\.ts:1: remove Symbol\.for service token; @wallpaperdb\/example-adapter-b uses colocated Effect Context\.Service keys/,
		);
		expect(result.stderr).toMatch(
			/example-platform\/src\/token\.ts:1: remove Symbol\.for service token/,
		);
	},
);

test(
	"architecture requires every capability-based workspace dependency to be declared and every declared package to be a dependency",
	serviceCompositionTests,
	(t) => {
		const undeclared = delegatedLayoutFixture(t, {
			adapterPackages: ["@wallpaperdb/example-adapter-a"],
		});
		const missing = undeclared.run("apps/example");
		expect(missing.status).toBe(1);
		expect(missing.stderr).toMatch(
			/workspace dependency @wallpaperdb\/example-adapter-b depends on @wallpaperdb\/example-capabilities; declare it in adapterPackages or sharedAdapterPackages/,
		);
		expect(missing.stderr).not.toMatch(/example-library/);

		const unknown = delegatedLayoutFixture(t, {
			adapterPackages: [
				"@wallpaperdb/example-adapter-a",
				"@wallpaperdb/example-adapter-b",
				"@wallpaperdb/example-adapter-missing",
			],
		});
		const result = unknown.run("apps/example");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/adapterPackages entry @wallpaperdb\/example-adapter-missing must be declared in dependencies/,
		);
		expect(result.stderr).toMatch(
			/adapterPackages entry @wallpaperdb\/example-adapter-missing was not found under packages\//,
		);
	},
);

test.for<[string, Record<string, unknown>, RegExp]>([
	[
		"overlapping roles",
		{ sharedAdapterPackages: ["@wallpaperdb/example-adapter-a"] },
		/@wallpaperdb\/example-adapter-a cannot be both an adapter package and a shared adapter package/,
	],
	[
		"the capabilities package as an adapter",
		{
			adapterPackages: [
				"@wallpaperdb/example-adapter-a",
				"@wallpaperdb/example-adapter-b",
				"@wallpaperdb/example-capabilities",
			],
		},
		/capabilitiesPackage @wallpaperdb\/example-capabilities cannot also be an adapter package/,
	],
	[
		"duplicate entries",
		{
			adapterPackages: [
				"@wallpaperdb/example-adapter-a",
				"@wallpaperdb/example-adapter-a",
			],
		},
		/adapterPackages must be an array of unique package names/,
	],
	[
		"non-package entries",
		{ sharedAdapterPackages: ["../example-platform"] },
		/sharedAdapterPackages must be an array of unique package names/,
	],
	[
		"adapter packages without a capabilities package",
		{ capabilitiesPackage: undefined },
		/adapterPackages and sharedAdapterPackages require capabilitiesPackage/,
	],
])(
	"architecture rejects delegated package configuration with %s",
	serviceCompositionTests,
	([, config, expected], t) => {
		const project = delegatedLayoutFixture(t, config);
		const result = project.run("apps/example");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(expected);
	},
);

test(
	"architecture applies contract placement and Symbol.for rules to a delegated capabilities package",
	serviceCompositionTests,
	(t) => {
		const project = delegatedLayoutFixture(t);
		expect(project.run("packages/example-capabilities").status).toBe(0);
		project.write(
			"packages/example-capabilities/src/capabilities/catalogue/implementation.ts",
			"export interface Listing { readonly id: string }\nexport const key = Symbol.for('catalogue');\n",
		);
		project.write(
			"packages/example-capabilities/src/capabilities/catalogue/index.ts",
			"export type { Item } from './contract.js';\nexport type { Listing } from './implementation.js';\n",
		);
		const result = project.run("packages/example-capabilities");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/capability public contract declaration Listing must reside in the contract module \(contract\.ts or contract\/\) rather than implementation\.ts/,
		);
		expect(result.stderr).toMatch(
			/catalogue\/implementation\.ts:2: remove Symbol\.for service token/,
		);
	},
);

test(
	"architecture requires transitively reachable capability-based packages to be declared and tolerates malformed sibling manifests",
	serviceCompositionTests,
	(t) => {
		const project = delegatedLayoutFixture(t);
		project.write("packages/broken/package.json", "{bad");
		const tolerated = project.run("apps/example");
		expect(tolerated.status, tolerated.stderr).toBe(0);

		project.write(
			"packages/example-adapter-c/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example-adapter-c",
				type: "module",
				peerDependencies: { "@wallpaperdb/example-capabilities": "*" },
			}),
		);
		project.write(
			"packages/example-adapter-c/src/index.ts",
			"export const token = Symbol.for('hidden');\n",
		);
		project.write(
			"packages/example-adapter-a/package.json",
			JSON.stringify({
				name: "@wallpaperdb/example-adapter-a",
				type: "module",
				dependencies: {
					"@wallpaperdb/example-capabilities": "workspace:*",
				},
				optionalDependencies: {
					"@wallpaperdb/example-adapter-c": "workspace:*",
				},
			}),
		);
		const result = project.run("apps/example");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(
			/workspace dependency @wallpaperdb\/example-adapter-c depends on @wallpaperdb\/example-capabilities; declare it in adapterPackages or sharedAdapterPackages/,
		);
	},
);
