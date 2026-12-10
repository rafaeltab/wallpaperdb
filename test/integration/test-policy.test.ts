import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { serviceCompositionTests } from "../helpers/tags.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));

test.each([
	[
		"valid assertion",
		"test('checks', { tags: ['scope/detail', 'boundary/unit'] }, () => expect(1).toBe(1));",
		0,
	],
	[
		"missing assertion",
		"test('never checks', { tags: ['scope/detail', 'boundary/unit'] }, () => {});",
		1,
	],
	[
		"focused test",
		"test.only('focused', { tags: ['scope/detail', 'boundary/unit'] }, () => expect(1).toBe(1));",
		1,
	],
])(
	"infra runner policy handles %s",
	serviceCompositionTests,
	async (_name, source, status) => {
		const workspace = path.join(repository, "infra");
		const directory = await mkdtemp(
			path.join(tmpdir(), "wallpaperdb-infra-test-policy-"),
		);
		try {
			await symlink(
				path.join(workspace, "node_modules"),
				path.join(directory, "node_modules"),
			);
			// Keep deliberately invalid runner fixtures outside the repository so
			// concurrent infra-local unit runs and test lint never discover them.
			const fixtures = path.join(directory, "nats/init/fixtures");
			await mkdir(fixtures, { recursive: true });
			const file = path.join(fixtures, "behavior.test.ts");
			await writeFile(
				file,
				`import { expect, test } from 'vitest';\n${source}\n`,
			);
			const result = spawnSync(
				process.execPath,
				[
					path.join(workspace, "node_modules/vitest/vitest.mjs"),
					"run",
					"--root",
					directory,
					"--config",
					path.join(workspace, "vitest.config.ts"),
					file,
					"--maxWorkers=1",
					"--no-file-parallelism",
				],
				{ cwd: directory, encoding: "utf8", timeout: 20_000 },
			);
			expect(result.error).toBeUndefined();
			expect(result.status, result.stdout + result.stderr).toBe(status);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);

test.each([
	[
		"valid assertion",
		"test('checks its outcome', { tags: ['scope/detail', 'boundary/unit'] }, () => expect(2 + 2).toBe(4));",
		0,
		"1 passed",
	],
	[
		"missing assertion",
		"test('never checks its outcome', { tags: ['scope/detail', 'boundary/unit'] }, () => {});",
		1,
		"expected any number of assertion",
	],
	[
		"focused test",
		"test.only('focused', { tags: ['scope/detail', 'boundary/unit'] }, () => expect(2 + 2).toBe(4));",
		1,
		"only",
	],
])(
	"shared runner policy handles %s",
	serviceCompositionTests,
	async (_name, source, status, diagnostic) => {
		const root = await mkdtemp(
			path.join(repository, "node_modules/.test-policy-"),
		);
		try {
			await writeFile(
				path.join(root, "behavior.test.mjs"),
				`import { expect, test } from 'vitest';\n${source}\n`,
			);
			await writeFile(
				path.join(root, "vitest.config.mjs"),
				`import { defineNativeConfig } from '@wallpaperdb/vitest-config';\nexport default defineNativeConfig({ test: { include: ['*.test.mjs'] } });\n`,
			);
			const result = spawnSync(
				process.execPath,
				[
					path.join(repository, "node_modules/vitest/vitest.mjs"),
					"run",
					"--root",
					root,
					"--config",
					path.join(root, "vitest.config.mjs"),
					"--maxWorkers=1",
					"--no-file-parallelism",
				],
				{ encoding: "utf8", timeout: 20_000 },
			);
			expect(result.error).toBeUndefined();
			expect(result.status).toBe(status);
			expect(result.stdout + result.stderr).toContain(diagnostic);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
);
