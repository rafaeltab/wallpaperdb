import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, type TestContext, test } from "vitest";
import { serviceCompositionTests } from "./test-tags.ts";

const hook = new URL("../.husky/pre-commit", import.meta.url).pathname;

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "pre-commit-hook-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const path = join(root, "path");
	const calls = join(root, "calls");
	mkdirSync(path, { recursive: true });
	const tool = (dir: string, name: string) => {
		mkdirSync(dir, { recursive: true });
		const file = join(dir, name);
		writeFileSync(file, `#!/bin/sh\necho "${file} $*" >> "${calls}"\n`);
		chmodSync(file, 0o755);
		return file;
	};
	return {
		pnpmOnPath: () => tool(path, "pnpm"),
		miseOnPath: () => tool(path, "mise"),
		miseAtDefault: () => tool(join(home, ".local", "bin"), "mise"),
		run: () => {
			const result = spawnSync("/bin/sh", [hook], {
				env: { HOME: home, PATH: path },
				encoding: "utf8",
			});
			expect(result.status, result.stderr).toBe(0);
			return existsSync(calls)
				? readFileSync(calls, "utf8").trim().split("\n")
				: [];
		},
	};
}

const check = "--workspace-root run lint:file-size --staged --write";

describe("pre-commit hook", serviceCompositionTests, () => {
	test("uses mise from its default install location when it isn't on PATH", (t) => {
		const f = fixture(t);
		f.pnpmOnPath();
		const mise = f.miseAtDefault();
		expect(f.run()).toEqual([`${mise} exec -- pnpm ${check}`]);
	});

	test("prefers mise on PATH", (t) => {
		const f = fixture(t);
		f.pnpmOnPath();
		f.miseAtDefault();
		const mise = f.miseOnPath();
		expect(f.run()).toEqual([`${mise} exec -- pnpm ${check}`]);
	});

	test("falls back to pnpm without mise", (t) => {
		const f = fixture(t);
		const pnpm = f.pnpmOnPath();
		expect(f.run()).toEqual([`${pnpm} ${check}`]);
	});
});
