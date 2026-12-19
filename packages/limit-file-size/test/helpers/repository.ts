import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "vitest";

/**
 * The environment without inherited Git variables, such as `GIT_DIR` or
 * `GIT_INDEX_FILE` from a Git hook, which would point Git at another
 * repository.
 */
export const gitEnvironment: NodeJS.ProcessEnv = Object.fromEntries(
	Object.entries(process.env).filter(
		([name]) =>
			!name.startsWith("GIT_") ||
			name === "GIT_CONFIG_NOSYSTEM" ||
			name === "GIT_CONFIG_GLOBAL",
	),
);

export function git(cwd: string, ...args: string[]) {
	return execFileSync(
		"git",
		["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
		{ cwd, env: gitEnvironment, encoding: "utf8", stdio: "pipe" },
	);
}

/** An empty Git repository removed when the test finishes. */
export function temporaryRepository(t: TestContext & object) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "limit-file-size-"));
	t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	git(root, "init", "--quiet", "--initial-branch=main");
	function write(relative: string, content: string | Uint8Array) {
		const filename = path.join(root, relative);
		fs.mkdirSync(path.dirname(filename), { recursive: true });
		fs.writeFileSync(filename, content);
		return filename;
	}
	return {
		root,
		write,
		git: (...args: string[]) => git(root, ...args),
		symlink(target: string, relative: string) {
			fs.symlinkSync(target, path.join(root, relative));
		},
	};
}
