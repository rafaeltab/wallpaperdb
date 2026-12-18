import type { TestContext } from "vitest";
import { temporaryRepository } from "./repository.ts";

/** A repository holding one backend application, apps/example. */
export function fixture(
	t: TestContext & object,
	allowedCapabilityDependencies = {},
	configOverrides = {},
) {
	const repository = temporaryRepository(t, "architecture-");
	repository.directories("apps/example/src", "apps/example/test");
	repository.write(
		"apps/example/package.json",
		JSON.stringify({ name: "@wallpaperdb/example", type: "module" }),
	);
	repository.write(
		"apps/example/quality.config.json",
		JSON.stringify({
			allowedCapabilityDependencies,
			publicModules: ["adapters/search"],
			...configOverrides,
		}),
	);
	return {
		...repository,
		source: (relative: string, content: string) =>
			repository.write(`apps/example/src/${relative}`, content),
		run: () => repository.run("apps/example"),
		/** Opts apps/example in to the architecture check. */
		optIn: () =>
			repository.write(
				"apps/example/package.json",
				JSON.stringify({
					name: "@wallpaperdb/example",
					scripts: {
						"lint:architecture": "wallpaperdb-check-architecture apps/example",
					},
				}),
			),
	};
}

export type Fixture = ReturnType<typeof fixture>;

export function validGraph(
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

export function adapterIsolationFixture(t: TestContext & object) {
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

export function contractPlacementFixture(t: TestContext & object) {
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
