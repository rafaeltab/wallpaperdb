import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type TestContext } from "vitest";

function checkConfig(
	context: TestContext,
	source: string,
	file = "turbo.json",
) {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-turbo-config-"));
	context.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, file), source);
	return spawnSync(
		process.execPath,
		[fileURLToPath(new URL("./check-turbo-config.ts", import.meta.url))],
		{ cwd: root, encoding: "utf8", timeout: 10_000 },
	);
}

for (const file of ["turbo.json", "turbo.jsonc"]) {
	test(`accepts shared tasks, root tasks, and references to package tasks in ${file}`, (context) => {
		const result = checkConfig(
			context,
			`{
				// Turbo accepts comments and trailing commas.
				"tasks": {
					"build": {},
					"//#coverage": { "dependsOn": ["@wallpaperdb/example#build"] },
				},
			}`,
			file,
		);

		expect(result.status, result.stderr).toBe(0);
	});
}

test("reports every package-qualified task defined at the root", (context) => {
	const result = checkConfig(
		context,
		JSON.stringify({
			tasks: { "@wallpaperdb/example#build": {}, "tools#lint": {} },
		}),
	);

	expect(result.status, result.stderr).toBe(1);
	expect(result.stderr).toContain('"@wallpaperdb/example#build"');
	expect(result.stderr).toContain('"tools#lint"');
	expect(result.stderr).toContain("package's turbo.json");
});

test("reports invalid Turbo configuration", (context) => {
	const result = checkConfig(context, '{"tasks": {');

	expect(result.status, result.stderr).toBe(1);
	expect(result.stderr).toContain("turbo.json");
});
