import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "vitest";
import { type CliResult, runCli } from "../../src/cli.ts";

export interface CheckResult {
	readonly status: number;
	readonly stdout: string;
	readonly stderr: string;
}

function check(root: string, argument: string): CheckResult {
	const result: CliResult = runCli([argument], root);
	return {
		status: result.exitCode,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

/**
 * An empty temporary repository holding only the files a test writes, removed
 * when the test finishes.
 */
export function temporaryRepository(t: TestContext & object, prefix: string) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.writeFileSync(
		path.join(root, "pnpm-workspace.yaml"),
		"packages:\n  - apps/*\n  - packages/*\n",
	);
	function write(relative: string, content: string) {
		const filename = path.join(root, relative);
		fs.mkdirSync(path.dirname(filename), { recursive: true });
		fs.writeFileSync(filename, content);
		return filename;
	}
	/** Creates empty directories, such as a source root without files yet. */
	function directories(...relatives: string[]) {
		for (const relative of relatives) {
			fs.mkdirSync(path.join(root, relative), { recursive: true });
		}
	}
	return {
		root,
		write,
		directories,
		/** Checks one workspace, such as `apps/example`. */
		run: (target: string) => check(root, target),
		/** Checks workspace discovery and cross-workspace imports. */
		runWorkspaces: () => check(root, "--workspaces"),
	};
}

export type TemporaryRepository = ReturnType<typeof temporaryRepository>;
