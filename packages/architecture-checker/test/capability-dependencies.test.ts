
import { expect, test } from "vitest";
import {
	adapterIsolationFixture,
	fixture,
	validGraph,
} from "./helpers/fixtures.ts";
import { serviceCompositionTests } from "./helpers/tags.ts";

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
