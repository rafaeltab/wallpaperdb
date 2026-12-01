import { inventorySchema } from "../src/json.mjs";
import { repositoryRoot } from "../src/repository-root.mjs";
import { expect } from "vitest";

import { test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
const root = repositoryRoot();
test("the inventory selects coverage for Scripts and Web E2E helper unit suites", async () => {
	const directory = await mkdtemp(resolve(tmpdir(), "coverage-inventory-"));
	try {
		execFileSync(
			process.execPath,
			[resolve(root, "packages/coverage-runtime/dist/inventory.mjs")],
			{
				cwd: directory,
				env: {
					...process.env,
					WALLPAPERDB_COVERAGE_REPO_ROOT: root,
					WALLPAPERDB_COVERAGE_REPO_OUTPUT_ROOT: directory,
				},
			},
		);
		const { tiers } = inventorySchema.parse(
			JSON.parse(await readFile(`${directory}/matrix.json`, "utf8")),
		);
		const scripts = tiers.filter((row) => row.workspace === "scripts");
		expect(scripts.length).toBe(1);
		expect(scripts[0].script).toBe("test:unit");
		expect(scripts[0].runtime).toBe(".");
		expect(scripts[0].config).toBe("vitest.config.ts");
		expect(scripts[0].coverage).toBe(true);
		expect(tiers.filter((row) => row.workspace === "apps/web-e2e")).toEqual([
			expect.objectContaining({ script: "test:unit", coverage: true }),
		]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
