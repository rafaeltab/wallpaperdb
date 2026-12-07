import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { reportSchema } from "../dist/json.mjs";
import { createCoverageMap, publishReports } from "../dist/publish-reports.mjs";
import { reportInput } from "../dist/report-input.mjs";
import {
	functionalDetailTests,
	serviceCompositionTests,
} from "./helpers/tags.mts";

test(
	"publish-reports preserves the coverage contract",
	serviceCompositionTests,
	async () => {
		const directory = await mkdtemp(resolve(tmpdir(), "coverage-publication-"));
		try {
			const path = resolve(directory, "original.ts"),
				loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 10 } };
			const measured = {
				path,
				statementMap: {
					0: loc,
					1: { start: { line: 2, column: 0 }, end: { line: 2, column: 10 } },
				},
				fnMap: { 0: { name: "run", loc, decl: loc, line: 1 } },
				branchMap: { 0: { type: "if", loc, locations: [loc, loc], line: 1 } },
				s: { 0: 2, 1: 0 },
				f: { 0: 2 },
				b: { 0: [2, 0] },
			};
			const merged = createCoverageMap({ [path]: measured });
			merged.merge({
				[path]: {
					...measured,
					s: { 0: 1, 1: 0 },
					f: { 0: 1 },
					b: { 0: [1, 0] },
				},
			});
			await writeFile(path, "first();\nsecond();\n");
			await publishReports(merged, `${directory}/merged`);
			const output = JSON.parse(
				await readFile(`${directory}/merged/coverage-final.json`, "utf8"),
			);
			expect(output[path].s).toStrictEqual({ 0: 3, 1: 0 });
			expect(output[path].b).toStrictEqual({ 0: [3, 0] });
			const lcov = await readFile(`${directory}/merged/lcov.info`, "utf8");
			assert.match(lcov, /DA:1,3/);
			assert.match(lcov, /DA:2,0/);
			assert.match(lcov, /BRDA:1,0,1,0/);
			assert.match(
				await readFile(`${directory}/merged/index.html`, "utf8"),
				/original\.ts/,
			);
			const unexecuted = {
				...measured,
				s: { 0: 0, 1: 0 },
				f: { 0: 0 },
				b: { 0: [0, 0] },
			};
			await publishReports(
				createCoverageMap({ [path]: unexecuted }),
				`${directory}/unexecuted`,
			);
			const unloaded = await readFile(
				`${directory}/unexecuted/lcov.info`,
				"utf8",
			);
			assert.match(unloaded, /DA:1,0/);
			assert.match(unloaded, /DA:2,0/);
			assert.match(unloaded, /LF:2/);
			assert.match(unloaded, /FNF:1/);
			assert.match(unloaded, /FNH:0/);
			assert.match(unloaded, /BRF:2/);
			assert.match(unloaded, /BRH:0/);
			expect(() =>
				reportSchema.parse({ [path]: { ...measured, s: { 0: NaN, 1: 0 } } }),
			).toThrow(/Invalid coverage counters/);
			await mkdir(`${directory}/coverage`);
			await writeFile(
				`${directory}/coverage/coverage-summary.json`,
				await readFile(`${directory}/merged/coverage-summary.json`),
			);
			const summary = spawnSync(
				process.execPath,
				[
					resolve(
						fileURLToPath(new URL("../../../", import.meta.url)),
						"scripts/coverage-summary.ts",
					),
				],
				{ cwd: directory, encoding: "utf8" },
			);
			expect(summary.status, summary.stderr).toBe(0);
			expect(summary.stdout).toContain("=== COVERAGE SUMMARY ===");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);

test(
	"merges an unknown end column with the measured end column",
	functionalDetailTests,
	() => {
		const root = resolve("/repository");
		const path = "src/original.ts";
		const known = {
			start: { line: 1, column: 0 },
			end: { line: 1, column: 10 },
		};
		const report = {
			path,
			statementMap: { 0: known },
			s: { 0: 2 },
			fnMap: {},
			f: {},
			branchMap: {},
			b: {},
		};
		const merged = createCoverageMap(reportInput({ [path]: report }, root));
		merged.merge(
			reportInput(
				{
					[path]: {
						...report,
						statementMap: { 0: { ...known, end: { line: 1, column: null } } },
						s: { 0: 3 },
					},
				},
				root,
			),
		);

		const file = merged.fileCoverageFor(resolve(root, path));
		expect(file.statementMap).toEqual({ 0: known });
		expect(file.s).toEqual({ 0: 5 });
	},
);
