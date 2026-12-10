import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "vitest";

export interface TemporaryFixture {
	readonly root: string;
	readonly write: (relativePath: string, content: string) => string;
}

export function createTemporaryFixture(
	t: TestContext & object,
	prefix: string,
): TemporaryFixture {
	const root = mkdtempSync(join(tmpdir(), prefix));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const write = (relativePath: string, content: string) => {
		const target = join(root, relativePath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
		return target;
	};
	return { root, write };
}

export const TURBO_ROOT_GITIGNORE = [
	"node_modules/",
	".turbo/",
	"dist/",
	"*.tsbuildinfo",
	".worktree",
	".env",
	"apps/asset/.authority.json",
].join("\n");

export function writeGitIgnoredLintArtifacts(fixture: TemporaryFixture) {
	fixture.write("dist/artifact.js", "export const built = 1;\n");
	fixture.write("packages/example/tsconfig.tsbuildinfo", "{}");
	fixture.write("apps/asset/.authority.json", '{"secret":"ephemeral"}');
	fixture.write(".worktree", "COMPOSE_PROJECT_NAME=local\n");
	fixture.write("apps/example/.env", "SECRET=value\n");
	fixture.write("apps/example/swagger.json", '{"openapi":"3.1.0"}');
	fixture.write("apps/example/.vitest/screenshot.png", "png");
}
