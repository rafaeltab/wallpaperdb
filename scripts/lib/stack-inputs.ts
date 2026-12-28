import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	statSync,
} from "node:fs";
import { join, relative } from "node:path";

// What the verification stack builds its images from or mounts. Unknown files
// in these directories count, so a new app or package can't go unnoticed.
const included = [
	":(glob)apps/*/**",
	":(glob)packages/*/**",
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
// The images get these from the apps' build:test scripts.
const copiedFixtures = [
	"apps/color-extractor/test/fixtures",
	"apps/user/test/fixtures",
];
// Git ignores this build context and these generated files.
const toolchain = "apps/asset/.hdr-toolchain";
const appConfig = [".env", ".authority.json", ".workflow.json"];
const sharedConfig = [
	".worktree",
	"infra/.env",
	"infra/.operator-inbox.json",
	"infra/nats/.generated.conf",
];

export type StackInputs = { code: string; config: string };

function digest(root: string, paths: string[]) {
	const hash = createHash("sha256");
	for (const path of [...new Set(paths)].sort()) {
		const file = join(root, path);
		if (!existsSync(file)) continue;
		const stat = statSync(file);
		if (stat.isDirectory() && !lstatSync(file).isSymbolicLink()) continue;
		const content = stat.isDirectory()
			? readlinkSync(file)
			: readFileSync(file);
		const executable = (stat.mode & 0o100) !== 0;
		hash.update(JSON.stringify([path, executable, content.length]));
		hash.update(content);
	}
	return hash.digest("hex");
}

function filesIn(root: string, directory: string) {
	if (!existsSync(join(root, directory))) return [];
	return readdirSync(join(root, directory), {
		recursive: true,
		withFileTypes: true,
	}).map((entry) => relative(root, join(entry.parentPath, entry.name)));
}

/** Identifies the code and configuration that the running apps depend on. */
export async function stackInputs(
	root: string,
	git: (args: string[]) => Promise<string>,
): Promise<StackInputs> {
	const list = async (paths: string[]) => {
		const kinds = ["--cached", "--others", "--exclude-standard"];
		const files = await git(["ls-files", "-z", ...kinds, "--", ...paths]);
		return files.split("\0").filter(Boolean);
	};
	const apps = readdirSync(join(root, "apps"), { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && !otherApps.includes(entry.name))
		.map((entry) => entry.name);
	return {
		code: digest(root, [
			...(await list([...included, ...excluded])),
			...(await list(copiedFixtures)),
			...filesIn(root, toolchain),
		]),
		config: digest(root, [
			...sharedConfig,
			...apps.flatMap((app) => appConfig.map((file) => `apps/${app}/${file}`)),
		]),
	};
}
