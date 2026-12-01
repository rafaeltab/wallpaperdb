import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("local coverage merges declared Vitest reports and ignores stale E2E reports", async () => {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-coverage-"));
	try {
		writeFileSync(join(root, "package.json"), "{}");
		writeFileSync(
			join(root, "pnpm-workspace.yaml"),
			"packages:\n  - packages/*\n",
		);
		writeFileSync(join(root, ".gitignore"), "coverage/\n.coverage-runtime/\n");
		for (const [name, scripts, reports] of [
			[
				"ordinary",
				{
					"test:unit": "vitest run --coverage",
					"test:integration": "vitest run --coverage",
				},
				["unit", "integration"],
			],
			["flat", { "test:unit": "vitest run --coverage" }, ["unit"]],
			["container", { "test:e2e": "playwright test" }, ["e2e"]],
		] as const) {
			const workspace = join(root, "packages", name);
			mkdirSync(join(workspace, "src"), { recursive: true });
			writeFileSync(
				join(workspace, "package.json"),
				JSON.stringify({ name, scripts }),
			);
			const source = join(workspace, "src", name + ".ts");
			writeFileSync(source, "export const value=1;\n");
			const loc = {
				start: { line: 1, column: 0 },
				end: { line: 1, column: 21 },
			};
			const key = `packages/${name}/src/${name}.ts`;
			const data = {
				[key]: {
					path: key,
					statementMap: { 0: loc },
					s: { 0: 1 },
					fnMap: {},
					f: {},
					branchMap: {},
					b: {},
				},
			};
			for (const report of reports) {
				const directory = join(workspace, "coverage", report);
				mkdirSync(directory, { recursive: true });
				writeFileSync(
					join(directory, "coverage-final.json"),
					JSON.stringify(data),
				);
			}
		}
		const env = { ...process.env };
		delete env.WALLPAPERDB_COVERAGE_REPO_ROOT;
		const merge = (...args: string[]) =>
			spawnSync(
				process.execPath,
				[
					"--no-experimental-strip-types",
					new URL(
						"../packages/coverage-runtime/dist/command.mjs",
						import.meta.url,
					).pathname,
					...args,
				],
				{
					cwd: root,
					encoding: "utf8",
					env,
				},
			);
		const result = merge("--merge-only");
		expect(result.status, result.stderr).toBe(0);
		const coverage = readFileSync(join(root, "coverage/lcov.info"), "utf8");
		expect(coverage).toMatch(/ordinary\.ts/);
		expect(coverage).toMatch(/flat\.ts/);
		expect(coverage).toMatch(/DA:1,2/);
		expect(coverage).toMatch(/DA:1,1/);
		expect(coverage).not.toMatch(/container|stale/);
		const unknown = merge("--merge-only", "--packages", "ordinary,unknown");
		expect(unknown.status).not.toBe(0);
		expect(unknown.stderr).toContain(
			"No unit/integration coverage producer for unknown",
		);
		const unit = join(
			root,
			"packages/ordinary/coverage/unit/coverage-final.json",
		);
		const savedUnit = readFileSync(unit);
		rmSync(unit);
		const missing = merge("--merge-only");
		expect(missing.status).not.toBe(0);
		expect(missing.stderr).toMatch(
			/ordinary.*coverage.*unit.*coverage-final.json/,
		);
		writeFileSync(unit, savedUnit);
		for (const [shard, workspace] of [
			["repository", "ordinary"],
			["factory", "flat"],
		]) {
			const directory = join(root, "coverage/shards", shard);
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				join(directory, "coverage-final.json"),
				readFileSync(
					join(
						root,
						"packages",
						workspace,
						"coverage/unit/coverage-final.json",
					),
				),
			);
		}
		const merged = merge("--merge-shards");
		expect(merged.status, merged.stderr).toBe(0);
		const aggregate = JSON.parse(
			readFileSync(join(root, "coverage/coverage-final.json"), "utf8"),
		);
		expect(Object.keys(aggregate).sort()).toEqual([
			"packages/flat/src/flat.ts",
			"packages/ordinary/src/ordinary.ts",
		]);
		rmSync(join(root, "coverage/shards/factory/coverage-final.json"));
		expect(merge("--merge-shards").status).not.toBe(0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
