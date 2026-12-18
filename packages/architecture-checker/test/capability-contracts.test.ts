import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import {
	contractPlacementFixture,
	fixture,
	validGraph,
} from "./helpers/fixtures.ts";
import { serviceCompositionTests } from "./helpers/tags.ts";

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
			/capabilities\/catalogue\/index\.ts:2:.*from the contract module/,
		);
		expect(inlineDeclared.stderr).toMatch(
			/capabilities\/catalogue\/index\.ts:3:.*from the contract module/,
		);
		expect(inlineDeclared.stderr).toMatch(
			/capabilities\/catalogue\/index\.ts:4:.*from the contract module/,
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
	"architecture traces contracts that implementation files import and re-export within their capability",
	serviceCompositionTests,
	(t) => {
		const project = contractPlacementFixture(t);
		project.source(
			"capabilities/catalogue/ports.ts",
			[
				"import { Data } from 'effect';",
				"export interface ImportedPort { readonly ok: boolean }",
				"export class ImportedError extends Data.TaggedError('ImportedError')<{}> {}",
				"export const helper = () => 1;",
			].join("\n"),
		);
		project.source(
			"capabilities/catalogue/relay.ts",
			[
				"import { ImportedError } from './ports.js';",
				"import type { ImportedPort } from './ports.js';",
				"import { helper } from './ports.js';",
				"import * as everything from './ports.js';",
				"import { search } from '../search/index.js';",
				"export { ImportedError as RelayedError, ImportedPort as RelayedPort, helper as relayedHelper, everything as relayedNamespace, search as relayedSearch };",
			].join("\n"),
		);
		project.source(
			"capabilities/search/contract.ts",
			"export type SearchQuery = string;\n",
		);
		project.source(
			"capabilities/search/implementation.ts",
			"import { Data } from 'effect';\nexport class SearchError extends Data.TaggedError('SearchError')<{}> {}\nexport const search = () => 1;\n",
		);
		project.source(
			"capabilities/search/index.ts",
			"export type { SearchQuery } from './contract.js';\nexport { search } from './implementation.js';\n",
		);
		project.source(
			"capabilities/catalogue/index.ts",
			"export { RelayedError, RelayedPort, relayedHelper, relayedNamespace, relayedSearch } from './relay.js';\n",
		);
		const result = project.run();
		expect(result.stderr).toMatch(/RelayedError.*contract\.ts/);
		expect(result.stderr).toMatch(/RelayedPort.*contract\.ts/);
		expect(result.stderr).not.toMatch(
			/relayedHelper|relayedNamespace|relayedSearch/,
		);
	},
);

test(
	"architecture rejects standalone exported service keys in implementation files including specifier-less and default exports",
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
				"class DefaultHiddenService extends Context.Service<DefaultHiddenService, { readonly ok: boolean }>()('wallpaperdb.example.DefaultHidden') {}",
				"export default DefaultHiddenService;",
			].join("\n"),
		);
		standaloneKeyProject.source(
			"capabilities/catalogue/index.ts",
			"export { normalizeQuery } from './implementation.js';\n",
		);
		const standaloneKey = standaloneKeyProject.run();
		expect(standaloneKey.status).toBe(1);
		expect(standaloneKey.stderr).toMatch(
			/capabilities\/catalogue\/implementation\.ts:2: capability service key must reside in the contract module \(contract\.ts or contract\/\) rather than implementation\.ts/,
		);
		expect(standaloneKey.stderr).toMatch(
			/capabilities\/catalogue\/implementation\.ts:7: capability service key must reside in the contract module/,
		);
		expect(standaloneKey.stderr).toMatch(
			/capabilities\/catalogue\/implementation\.ts:4: capability service key must reside in the contract module \(contract\.ts or contract\/\) rather than implementation\.ts/,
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
