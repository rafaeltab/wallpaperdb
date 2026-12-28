import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// What the verification stack builds its images from or mounts. Unknown files
// in these directories count, so a new app or package can't go unnoticed.
const included = [
	"apps",
	"packages",
	"infra",
	"patches",
	"scripts/entrypoint.sh",
	"scripts/operator-inbox.ts",
	"scripts/package.json",
	"scripts/tsconfig.coverage.json",
	".dockerignore",
	".npmrc",
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"turbo.json",
];
// The stack doesn't start these.
const otherApps = ["factory", "tags", "web-e2e"];
const excluded = [
	...otherApps.map((app) => `apps/${app}/**`),
	"infra/turbo-cache/**",
	"packages/factory-*/**",
	"packages/github-*/**",
	"packages/test*/**",
	"**/*.md",
	"**/test/**",
	"**/tests/**",
	"**/*.test.*",
	"**/*.spec.*",
	"**/vitest*.config.*",
].map((pattern) => `:(exclude,glob)${pattern}`);
const appConfig = [".env", ".authority.json", ".workflow.json"];
const sharedConfig = [
	".worktree",
	"infra/.env",
	"infra/.operator-inbox.json",
	"infra/nats/.generated.conf",
];

export type StackInputs = { code: string; config: string };

const digest = (text: string) =>
	createHash("sha256").update(text).digest("hex");

/** Identifies the code and configuration that the running apps depend on. */
export async function stackInputs(
	root: string,
	git: (args: string[], env: NodeJS.ProcessEnv) => Promise<string>,
): Promise<StackInputs> {
	const apps = readdirSync(join(root, "apps")).filter(
		(app) => !otherApps.includes(app),
	);
	// Git ignores these files, because most hold secrets.
	const config = [
		...sharedConfig,
		...apps.flatMap((app) => appConfig.map((file) => `apps/${app}/${file}`)),
	].map((path) => {
		const file = join(root, path);
		return [path, existsSync(file) ? digest(readFileSync(file, "utf8")) : null];
	});
	// A separate index sees uncommitted files without touching the user's.
	const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-verify-index-"));
	const env = { GIT_INDEX_FILE: join(directory, "index") };
	try {
		await git(["read-tree", "HEAD"], env);
		await git(["add", "--all"], env);
		const files = await git(
			["ls-files", "--stage", "--", ...included, ...excluded],
			env,
		);
		return { code: digest(files), config: digest(JSON.stringify(config)) };
	} finally {
		rmSync(directory, { recursive: true });
	}
}
