import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { serviceCompositionTests } from "../helpers/tags.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const workspace = path.join(repository, "apps/ingestor");
const manifestPath = path.join(workspace, "package.json");
const requireFromIngestor = createRequire(manifestPath);
// The native worker and the test file must import the same Vitest installation.
const { createVitest, parseCLI }: typeof import("vitest/node") = await import(
	pathToFileURL(requireFromIngestor.resolve("vitest/node")).href
);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const { options } = parseCLI(manifest.scripts["test:integration"]);
const instrumentation = {
	...options,
	config: path.resolve(workspace, options.config || "vitest.config.ts"),
	coverage: { enabled: false },
	watch: false,
};
const outageTest =
	"dist/compiled/test/instrumentation/telemetry-availability.test.js";

test(
	"all ten independently containerized outage cases opt into bounded scheduling",
	serviceCompositionTests,
	async () => {
		const runner = await createVitest({
			...instrumentation,
			root: workspace,
			reporters: [],
		});
		try {
			const result = await runner.collect([outageTest], { staticParse: false });
			expect(result.unhandledErrors).toEqual([]);
			expect(result.testModules.flatMap((module) => module.errors())).toEqual(
				[],
			);
			const cases = result.testModules.flatMap((module) => [
				...module.children.allTests(),
			]);
			expect(cases).toHaveLength(10);
			expect(cases.every((test) => test.options.concurrent)).toBe(true);
		} finally {
			await runner.close();
		}
	},
);

test.each([
	{ hosted: undefined, peak: 1 },
	{ hosted: "false", peak: 1 },
	{ hosted: "true", peak: 2 },
])(
	"Ingestor outage scheduling has peak $peak with GITHUB_ACTIONS=$hosted",
	serviceCompositionTests,
	async ({ hosted, peak }) => {
		const root = await mkdtemp(
			path.join(tmpdir(), "wallpaperdb-outage-scheduling-"),
		);
		const previous = process.env.GITHUB_ACTIONS;
		const resultPath = path.join(root, "scheduling.json");
		try {
			if (hosted === undefined) delete process.env.GITHUB_ACTIONS;
			else process.env.GITHUB_ACTIONS = hosted;
			await mkdir(path.join(root, path.dirname(outageTest)), {
				recursive: true,
			});
			await mkdir(path.join(root, "node_modules"));
			await symlink(
				path.dirname(requireFromIngestor.resolve("vitest/package.json")),
				path.join(root, "node_modules/vitest"),
			);
			await writeFile(path.join(root, "package.json"), '{"type":"module"}');
			await writeFile(
				path.join(root, outageTest),
				`
      import { afterAll, it } from 'vitest';
      import { writeFileSync } from 'node:fs';
      let active = 0;
      let peak = 0;
      let completed = 0;
      it.concurrent.for([1, 2, 3, 4])('owned case %s', { tags: ['scope/service-composition', 'boundary/integration'] }, async (_case, { expect }) => {
        active++;
        peak = Math.max(peak, active);
        try {
          expect(active).toBeLessThanOrEqual(${peak});
          await new Promise(resolve => setImmediate(resolve));
        }
        finally { active--; completed++; }
      });
      afterAll(() => writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({ active, completed, peak })));
    `,
			);
			const runner = await createVitest({
				...instrumentation,
				root,
				reporters: [],
			});
			try {
				await runner.start();
				const files = runner.state.getFiles();
				expect(files.flatMap((file) => file.result?.errors ?? [])).toEqual([]);
				expect(files.map((file) => file.result?.state)).toEqual(["pass"]);
				expect(runner.state.getUnhandledErrors()).toEqual([]);
				expect(JSON.parse(await readFile(resultPath, "utf8"))).toEqual({
					active: 0,
					completed: 4,
					peak,
				});
			} finally {
				await runner.close();
			}
		} finally {
			if (previous === undefined) delete process.env.GITHUB_ACTIONS;
			else process.env.GITHUB_ACTIONS = previous;
			await rm(root, { recursive: true, force: true });
		}
	},
);
