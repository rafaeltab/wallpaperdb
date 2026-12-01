import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";
import { repositoryRoot } from "../dist/repository-root.mjs";

test.each([
	{ args: ["--unknown"], error: /Unknown coverage argument/ },
	{ args: ["--package", "../escape"], error: /Select workspace short names/ },
])(
	"coverage CLI rejects $args before starting collection",
	({ args, error }) => {
		const run = spawnSync(
			process.execPath,
			[
				join(repositoryRoot(), "packages/coverage-runtime/dist/command.mjs"),
				...args,
			],
			{
				encoding: "utf8",
				env: { ...process.env },
				timeout: 30000,
			},
		);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toMatch(error);
	},
);
