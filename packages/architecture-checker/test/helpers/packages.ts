import type { TestContext } from "vitest";
import { temporaryRepository } from "./repository.ts";

/**
 * A repository holding a shared capability package,
 * packages/example-capabilities, and an application, apps/example, that
 * delegates its capabilities to it.
 */
export function sharedPackageFixture(
	t: TestContext & object,
	options: {
		allowedCapabilityDependencies?: Record<string, string[]>;
		exports?: Record<string, unknown>;
	} = {},
) {
	const project = temporaryRepository(t, "architecture-pkg-");
	project.write(
		"packages/example-capabilities/package.json",
		JSON.stringify({
			name: "@wallpaperdb/example-capabilities",
			type: "module",
			exports: options.exports ?? {
				"./catalogue": {
					types: "./src/capabilities/catalogue/index.ts",
					import: "./dist/src/capabilities/catalogue/index.js",
				},
			},
			scripts: {
				"lint:architecture":
					"wallpaperdb-check-architecture packages/example-capabilities",
			},
		}),
	);
	project.write(
		"packages/example-capabilities/quality.config.json",
		JSON.stringify({
			publicModules: [],
			allowedCapabilityDependencies:
				options.allowedCapabilityDependencies ?? {},
		}),
	);
	project.write(
		"packages/example-capabilities/src/capabilities/catalogue/contract.ts",
		"export type Item = { id: string };\n",
	);
	project.write(
		"apps/example/package.json",
		JSON.stringify({
			name: "@wallpaperdb/example",
			type: "module",
			dependencies: {
				"@wallpaperdb/example-capabilities": "workspace:*",
			},
			scripts: {
				"lint:architecture": "wallpaperdb-check-architecture apps/example",
			},
		}),
	);
	project.write(
		"apps/example/quality.config.json",
		JSON.stringify({
			capabilitiesPackage: "@wallpaperdb/example-capabilities",
			publicModules: ["adapters/search"],
		}),
	);
	project.directories("apps/example/src", "apps/example/test");
	return project;
}

export function delegatedLayoutFixture(
	t: TestContext & object,
	config: Record<string, unknown> = {},
) {
	const project = sharedPackageFixture(t);
	project.write(
		"packages/example-capabilities/src/capabilities/catalogue/index.ts",
		"export type { Item } from './contract.js';\n",
	);
	const hexagonPackage = (name: string) =>
		project.write(
			`packages/${name}/package.json`,
			JSON.stringify({
				name: `@wallpaperdb/${name}`,
				type: "module",
				dependencies: { "@wallpaperdb/example-capabilities": "workspace:*" },
			}),
		);
	for (const name of ["example-adapter-a", "example-adapter-b"]) {
		hexagonPackage(name);
		project.write(
			`packages/${name}/src/index.ts`,
			"import type { Item } from '@wallpaperdb/example-capabilities/catalogue';\nimport { platform } from '@wallpaperdb/example-platform';\nexport const adapter = (item: Item) => platform(item.id);\n",
		);
	}
	hexagonPackage("example-platform");
	project.write(
		"packages/example-platform/src/index.ts",
		"export const platform = (value: string) => value;\n",
	);
	project.write(
		"packages/example-library/package.json",
		JSON.stringify({ name: "@wallpaperdb/example-library", type: "module" }),
	);
	const dependencies = Object.fromEntries(
		[
			"example-capabilities",
			"example-adapter-a",
			"example-adapter-b",
			"example-platform",
			"example-library",
		].map((name) => [`@wallpaperdb/${name}`, "workspace:*"]),
	);
	project.write(
		"apps/example/package.json",
		JSON.stringify({
			name: "@wallpaperdb/example",
			type: "module",
			dependencies,
			scripts: {
				"lint:architecture": "wallpaperdb-check-architecture apps/example",
			},
		}),
	);
	project.write(
		"apps/example/quality.config.json",
		JSON.stringify({
			capabilitiesPackage: "@wallpaperdb/example-capabilities",
			adapterPackages: [
				"@wallpaperdb/example-adapter-a",
				"@wallpaperdb/example-adapter-b",
			],
			sharedAdapterPackages: ["@wallpaperdb/example-platform"],
			publicModules: [],
			...config,
		}),
	);
	return project;
}
