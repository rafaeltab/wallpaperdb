import { repositoryRoot } from "../dist/repository-root.mjs";
import { expect } from "vitest";
import assert from "node:assert/strict";

import { spawnSync } from "node:child_process";

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";

import { tmpdir } from "node:os";

import { resolve } from "node:path";

import { coverageMap, publishReports } from "../dist/publish-reports.mjs";

import { test } from "vitest";
test("publish-reports preserves the coverage contract", async () => {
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
			fnMap: { 0: { name: "run", loc, decl: loc } },
			branchMap: { 0: { type: "if", loc, locations: [loc, loc] } },
			s: { 0: 2, 1: 0 },
			f: { 0: 2 },
			b: { 0: [2, 0] },
		};
		const merged = coverageMap({ [path]: measured });
		merged.merge(
			coverageMap({
				[path]: {
					...measured,
					s: { 0: 1, 1: 0 },
					f: { 0: 1 },
					b: { 0: [1, 0] },
				},
			}),
		);
		await publishReports(merged.toJSON(), `${directory}/merged`);
		const output = JSON.parse(
			await readFile(`${directory}/merged/coverage-final.json`, "utf8"),
		);
		expect(output[path].s).toStrictEqual({ 0: 3, 1: 0 });
		expect(output[path].b).toStrictEqual({ 0: [3, 0] });
		const lcov = await readFile(`${directory}/merged/lcov.info`, "utf8");
		assert.match(lcov, /DA:1,3/);
		assert.match(lcov, /DA:2,0/);
		assert.match(lcov, /BRDA:1,0,1,0/);
		const empty = {
			...measured,
			all: true,
			fnMap: { 0: { name: "(empty-report)", loc, decl: loc } },
			s: { 0: 0, 1: 0 },
			f: { 0: 0 },
			b: { 0: [0, 0] },
		};
		await publishReports({ [path]: empty }, `${directory}/empty`);
		const unloaded = await readFile(`${directory}/empty/lcov.info`, "utf8");
		assert.match(unloaded, /DA:1,0/);
		assert.match(unloaded, /DA:2,0/);
		assert.match(unloaded, /LF:2/);
		assert.match(unloaded, /FNF:0/);
		assert.match(unloaded, /BRF:0/);
		await expect(() =>
			publishReports(
				{ [path]: { ...measured, s: { 0: NaN, 1: 0 } } },
				`${directory}/invalid`,
			),
		).rejects.toThrow(/Invalid coverage counters/);
		await mkdir(`${directory}/coverage`);
		await writeFile(
			`${directory}/coverage/coverage-summary.json`,
			await readFile(`${directory}/merged/coverage-summary.json`),
		);
		await writeFile(
			`${directory}/coverage/compiled-manifest.json`,
			JSON.stringify({
				workspaces: ["apps/factory"],
			}),
		);
		const summary = spawnSync(
			process.execPath,
			[resolve(repositoryRoot(), "scripts/coverage-summary.ts")],
			{ cwd: directory, encoding: "utf8" },
		);
		expect(summary.status, summary.stderr).toBe(0);
		assert.match(
			summary.stdout,
			/Compiled coverage scope: apps\/factory/,
			"summary displays the aggregate scope",
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
