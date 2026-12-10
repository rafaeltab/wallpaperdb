import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, test, type TestContext } from "vitest";
import {
	markdownLinkErrors,
	repositoryMarkdownLinkErrors,
} from "./check-markdown-links.ts";
import { isolatedTurboEnvironment } from "./lib/turbo-environment.ts";
import { functionalDetailTests, serviceCompositionTests } from "./test-tags.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const checkerScript = join(
	repositoryRoot,
	"scripts",
	"check-markdown-links.ts",
);

function createFixture(t: TestContext & object) {
	const root = mkdtempSync(join(tmpdir(), "markdown-links-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const write = (relativePath: string, content: string) => {
		const target = join(root, relativePath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
		return target;
	};
	return { root, write };
}

test(
	"resolves relative and repository-root links and reports missing or root-escaping targets",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write("apps/example/screen (1).png", "");
		fixture.write("Makefile", "");

		const readme = fixture.write(
			"apps/example/README.md",
			[
				'![image](<screen (1).png> "Screenshot")',
				"[spaced](screen%20(1).png#part) [local](../example/) [root](/Makefile)",
				"[build][build] and ![other image][image]",
				"",
				"[build]: ../../Makefile",
				"[image]: <screen (1).png>",
				"[unused]: not-linked.txt",
				"[external](https://example.com) [mail](mailto:a@example.com) [anchor](#part)",
				"`[example](absent.ts)`",
				"```md",
				"[example](absent.ts)",
				"```",
				"[HTTP contract](src/http/contract.ts)",
				"![missing][]",
				"[outside](../../../outside.md)",
				"",
				"[missing]: deleted.png",
			].join("\n"),
		);

		expect(markdownLinkErrors(fixture.root, readme)).toEqual([
			"apps/example/README.md:13: src/http/contract.ts",
			"apps/example/README.md:15: ../../../outside.md (link escapes repository root)",
			"apps/example/README.md:17: deleted.png",
		]);
	},
);

test(
	"checks maintained docs across OPERATIONS.md, docs, AGENTS.md, READMEs, and repository-authored skills",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write("Makefile", "");
		fixture.write("docs/existing.md", "# Existing\n");
		fixture.write(
			"README.md",
			"[Guide](docs/existing.md) [Broken](docs/missing.md)\n",
		);
		fixture.write(
			"AGENTS.md",
			"[Makefile](Makefile) [Missing Policy](docs/agents/missing.md)\n",
		);
		fixture.write(
			"docs/guide.md",
			"[Root Makefile](/Makefile) [Missing Sibling](absent.md)\n",
		);
		fixture.write(
			"apps/factory/OPERATIONS.md",
			"[Existing](../../docs/existing.md) [Missing Runbook](runbook.md)\n",
		);
		fixture.write(
			".agents/skills/wallpaperdb/local-skill/SKILL.md",
			[
				"# Local Skill",
				"[Reference](references/details.md)",
				"[Missing Guide](../../../../docs/missing-guide.md)",
			].join("\n"),
		);
		fixture.write(
			".agents/skills/wallpaperdb/local-skill/references/details.md",
			[
				"# Details",
				"[Back to skill](../SKILL.md#local-skill)",
				"[Missing Artifact](missing.md)",
			].join("\n"),
		);
		// Ignored directories and symlinks should not be walked or duplicated.
		fixture.write("node_modules/pkg/README.md", "[Broken](missing.md)\n");
		fixture.write("dist/README.md", "[Broken](missing.md)\n");
		symlinkSync(
			join(fixture.root, "AGENTS.md"),
			join(fixture.root, "CLAUDE.md"),
		);

		expect(repositoryMarkdownLinkErrors(fixture.root)).toEqual([
			".agents/skills/wallpaperdb/local-skill/SKILL.md:3: ../../../../docs/missing-guide.md",
			".agents/skills/wallpaperdb/local-skill/references/details.md:3: missing.md",
			"AGENTS.md:1: docs/agents/missing.md",
			"README.md:1: docs/missing.md",
			"apps/factory/OPERATIONS.md:1: runbook.md",
			"docs/guide.md:1: absent.md",
		]);
	},
);

test(
	"skips gitignored mutation sandboxes and auth state that Turbo excludes from //#lint:markdown inputs",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write("docs/existing.md", "# Existing\n");
		fixture.write(
			"apps/example/README.md",
			"[Guide](../../docs/existing.md)\n",
		);
		fixture.write(
			"apps/example/.stryker-tmp/sandbox-1/README.md",
			"[Guide](../../docs/existing.md)\n",
		);
		fixture.write("apps/example/.auth/notes.md", "[Broken](missing.md)\n");

		expect(repositoryMarkdownLinkErrors(fixture.root)).toEqual([]);
	},
);

test(
	"rejects Markdown links targeting repository skills while allowing $<skillname> syntax, category links, and intra-skill links",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write(
			".agents/skills/wallpaperdb/write-readme/SKILL.md",
			"# Write README\n",
		);
		fixture.write(
			".agents/skills/wallpaperdb/testing/SKILL.md",
			"# Testing\n\n## Verify defect fixes\n",
		);
		fixture.write(
			".agents/skills/wallpaperdb/publish-pr/SKILL.md",
			"# Publish PR\n[Evidence](references/history-and-evidence.md)\n",
		);
		fixture.write(
			".agents/skills/wallpaperdb/publish-pr/references/history-and-evidence.md",
			"# History and Evidence\n[Publish PR](../SKILL.md)\n",
		);
		fixture.write(".agents/skills/engineering/tdd/SKILL.md", "# TDD\n");
		fixture.write(
			"skills-lock.json",
			JSON.stringify({
				version: 1,
				skills: {
					tdd: { source: "mattpocock/skills", sourceType: "github" },
				},
			}),
		);
		mkdirSync(join(fixture.root, ".claude", "skills"), { recursive: true });
		symlinkSync(
			"../../.agents/skills/wallpaperdb/write-readme",
			join(fixture.root, ".claude", "skills", "write-readme"),
		);

		// Valid structural links and $skillname prose references must pass.
		fixture.write(
			".agents/skills/README.md",
			[
				"# Skills",
				"- [WallpaperDB](wallpaperdb/)",
				"- [Engineering](engineering/)",
			].join("\n"),
		);
		fixture.write(
			"AGENTS.md",
			[
				"Follow [skill layout](.agents/skills/README.md).",
				"Use $write-readme, `$testing`, and $tdd.",
				"Example in code span: `[write-readme](.agents/skills/wallpaperdb/write-readme/SKILL.md)`.",
			].join("\n"),
		);
		fixture.write(
			".agents/skills/wallpaperdb/review-loop/SKILL.md",
			[
				"# Review Loop",
				"Use $testing for verification.",
				"Preserve evidence under [review evidence](../publish-pr/references/history-and-evidence.md).",
			].join("\n"),
		);

		// Forbidden Markdown links targeting skills must fail with actionable $<skillname> diagnostics.
		fixture.write(
			"docs/workflow.md",
			[
				"See [write-readme](../.agents/skills/wallpaperdb/write-readme/SKILL.md).",
				"See [write-readme dir](../.agents/skills/wallpaperdb/write-readme/).",
				"See [testing section](/.agents/skills/wallpaperdb/testing/SKILL.md#verify-defect-fixes).",
				"See [tdd](../.agents/skills/engineering/tdd/SKILL.md).",
				"See [claude symlink](../.claude/skills/write-readme/SKILL.md).",
				"See [ref style][wr].",
				"",
				"[wr]: ../.agents/skills/wallpaperdb/write-readme",
			].join("\n"),
		);

		expect(repositoryMarkdownLinkErrors(fixture.root)).toEqual([
			"docs/workflow.md:1: ../.agents/skills/wallpaperdb/write-readme/SKILL.md (use `$write-readme` instead of a Markdown link to a repository skill)",
			"docs/workflow.md:2: ../.agents/skills/wallpaperdb/write-readme/ (use `$write-readme` instead of a Markdown link to a repository skill)",
			"docs/workflow.md:3: /.agents/skills/wallpaperdb/testing/SKILL.md#verify-defect-fixes (use `$testing` instead of a Markdown link to a repository skill)",
			"docs/workflow.md:4: ../.agents/skills/engineering/tdd/SKILL.md (use `$tdd` instead of a Markdown link to a repository skill)",
			"docs/workflow.md:5: ../.claude/skills/write-readme/SKILL.md (use `$write-readme` instead of a Markdown link to a repository skill)",
			"docs/workflow.md:8: ../.agents/skills/wallpaperdb/write-readme (use `$write-readme` instead of a Markdown link to a repository skill)",
		]);
	},
);

test(
	"exempts third-party skill files and their supporting references listed in skills-lock.json",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write(
			"skills-lock.json",
			JSON.stringify({
				version: 1,
				skills: {
					"upstream-skill": {
						source: "example/skills",
						sourceType: "github",
					},
				},
			}),
		);
		fixture.write(
			".agents/skills/engineering/upstream-skill/SKILL.md",
			[
				"# Upstream Skill",
				"[Broken Upstream Link](missing-upstream.md)",
				"[Upstream Cross-Skill](../../wallpaperdb/local-skill/SKILL.md)",
			].join("\n"),
		);
		fixture.write(
			".agents/skills/engineering/upstream-skill/references/supporting.md",
			"# Supporting\n[Broken Reference](not-here.md)\n",
		);
		fixture.write(
			".agents/skills/wallpaperdb/local-skill/SKILL.md",
			"# Local Skill\nUse $upstream-skill.\n",
		);

		expect(repositoryMarkdownLinkErrors(fixture.root)).toEqual([]);
	},
);

test(
	"reports invalid JSON in skills-lock.json without spurious third-party skill errors",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write("skills-lock.json", "{not valid json");
		fixture.write(
			".agents/skills/engineering/upstream-skill/SKILL.md",
			"[Broken Upstream](missing.md)\n",
		);
		expect(repositoryMarkdownLinkErrors(fixture.root)).toEqual([
			"skills-lock.json: invalid JSON",
		]);
	},
);

test(
	"reports invalid skills-lock.json schema without spurious third-party skill errors",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write(
			"skills-lock.json",
			JSON.stringify({ version: 1, skills: [] }),
		);
		fixture.write(
			".agents/skills/engineering/upstream-skill/SKILL.md",
			"[Broken Upstream](missing.md)\n",
		);
		expect(repositoryMarkdownLinkErrors(fixture.root)).toEqual([
			'skills-lock.json: expected a JSON object with a "skills" object',
		]);
	},
);

test(
	"enforces skill-link rules for flat skill directories while exempting locked flat skills and reporting missing skill targets",
	functionalDetailTests,
	(t) => {
		const fixture = createFixture(t);
		fixture.write(
			"skills-lock.json",
			JSON.stringify({
				version: 1,
				skills: {
					"upstream-flat": { source: "example/skills", sourceType: "github" },
				},
			}),
		);
		fixture.write(
			".agents/skills/upstream-flat/SKILL.md",
			"[Broken](missing.md)\n",
		);
		fixture.write(".agents/skills/local-flat/SKILL.md", "# Local Flat\n");
		fixture.write(
			".agents/skills/local-flat/upstream-flat/notes.md",
			"[Broken Nested Doc](absent.md)\n",
		);
		fixture.write(
			"docs/guide.md",
			[
				"[Flat Skill](../.agents/skills/local-flat/SKILL.md)",
				"[Flat Dir](../.agents/skills/local-flat/)",
				"[Missing Skill](../.agents/skills/wallpaperdb/nonexistent/SKILL.md)",
			].join("\n"),
		);
		expect(repositoryMarkdownLinkErrors(fixture.root)).toEqual([
			".agents/skills/local-flat/upstream-flat/notes.md:1: absent.md",
			"docs/guide.md:1: ../.agents/skills/local-flat/SKILL.md (use `$local-flat` instead of a Markdown link to a repository skill)",
			"docs/guide.md:2: ../.agents/skills/local-flat/ (use `$local-flat` instead of a Markdown link to a repository skill)",
			"docs/guide.md:3: ../.agents/skills/wallpaperdb/nonexistent/SKILL.md",
		]);
	},
);

test(
	"CLI exits zero for valid fixtures and non-zero with diagnostics for broken and skill links",
	serviceCompositionTests,
	(t) => {
		const validFixture = createFixture(t);
		validFixture.write("docs/target.md", "# Target\n");
		validFixture.write(
			".agents/skills/wallpaperdb/sample/SKILL.md",
			"# Sample\n",
		);
		validFixture.write("README.md", "[Target](docs/target.md) and $sample\n");

		const ok = spawnSync(process.execPath, [checkerScript, validFixture.root], {
			encoding: "utf8",
		});
		expect(ok.error, ok.error?.message).toBe(undefined);
		expect(ok.status, ok.stderr).toBe(0);
		expect(ok.stderr).toBe("");

		const invalidFixture = createFixture(t);
		invalidFixture.write(
			".agents/skills/wallpaperdb/sample/SKILL.md",
			"# Sample\n",
		);
		invalidFixture.write(
			"apps/example/OPERATIONS.md",
			[
				"[Missing](missing.md)",
				"[Skill](../../.agents/skills/wallpaperdb/sample/SKILL.md)",
			].join("\n"),
		);

		const bad = spawnSync(
			process.execPath,
			[checkerScript, invalidFixture.root],
			{ encoding: "utf8" },
		);
		expect(bad.error, bad.error?.message).toBe(undefined);
		expect(bad.status).toBe(1);
		expect(bad.stderr).toContain("apps/example/OPERATIONS.md:1: missing.md");
		expect(bad.stderr).toContain("$sample");
	},
);

test(
	"maintained repository Markdown links and skill references are valid in the checkout",
	functionalDetailTests,
	() => {
		expect(repositoryMarkdownLinkErrors()).toEqual([]);
	},
);

test(
	"Turbo caches //#lint:markdown and invalidates when checked Markdown files, linked targets, skills-lock.json, or the checker change",
	serviceCompositionTests,
	(t) => {
		const fixture = createFixture(t);
		const productionConfig = JSON.parse(
			readFileSync(join(repositoryRoot, "turbo.json"), "utf8"),
		);
		const productionTasks = productionConfig.tasks;

		fixture.write(
			"package.json",
			JSON.stringify({
				name: "@wallpaperdb/root",
				private: true,
				packageManager: "pnpm@10.18.3",
				scripts: {
					lint: 'node -e ""',
					"lint:markdown": "node scripts/check-markdown-links.ts",
					"lint:dead-code": 'node -e ""',
				},
			}),
		);
		fixture.write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
		fixture.write(
			"pnpm-lock.yaml",
			"lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n",
		);
		fixture.write(
			".gitignore",
			[
				"node_modules/",
				".turbo/",
				"dist/",
				"*.tsbuildinfo",
				".worktree",
				".env",
				"apps/asset/.authority.json",
			].join("\n"),
		);
		fixture.write("apps/example/.gitignore", "swagger.json\n.vitest/\n");
		fixture.write(
			"turbo.json",
			JSON.stringify({
				futureFlags: productionConfig.futureFlags,
				tasks: {
					"//#lint": productionTasks["//#lint"],
					"//#lint:markdown": productionTasks["//#lint:markdown"],
					"//#lint:dead-code": { outputs: [] },
				},
			}),
		);
		mkdirSync(join(fixture.root, "scripts"), { recursive: true });
		copyFileSync(
			checkerScript,
			join(fixture.root, "scripts", "check-markdown-links.ts"),
		);
		symlinkSync(
			join(repositoryRoot, "scripts", "node_modules"),
			join(fixture.root, "scripts", "node_modules"),
		);
		fixture.write(
			"skills-lock.json",
			JSON.stringify({
				version: 1,
				skills: {
					"upstream-skill": { source: "example/skills", sourceType: "github" },
				},
			}),
		);
		fixture.write(
			".agents/skills/engineering/upstream-skill/SKILL.md",
			"[Upstream Broken](missing.md)\n",
		);
		fixture.write(
			".agents/skills/wallpaperdb/sample/SKILL.md",
			"# Sample\nUse $other.\n",
		);
		fixture.write(".agents/skills/wallpaperdb/other/SKILL.md", "# Other\n");
		fixture.write("docs/target.md", "# Target\n");
		fixture.write(
			"apps/example/src/linked.ts",
			"export const linked = true;\n",
		);
		fixture.write(
			"apps/example/OPERATIONS.md",
			["[Target](../../docs/target.md)", "[Linked Source](src/linked.ts)"].join(
				"\n",
			),
		);

		expect(spawnSync("git", ["init", "-q"], { cwd: fixture.root }).status).toBe(
			0,
		);
		expect(spawnSync("git", ["add", "."], { cwd: fixture.root }).status).toBe(
			0,
		);

		const turboBin = join(repositoryRoot, "node_modules", ".bin", "turbo");
		// Hosted runners switch Turbo to GitHub log groups, which drop the
		// "task: cache hit" prefixes these assertions read.
		const runTurboLint = () =>
			spawnSync(
				turboBin,
				[
					"run",
					"lint",
					"//#lint:markdown",
					"--filter=//",
					"--log-order=stream",
				],
				{
					cwd: fixture.root,
					encoding: "utf8",
					timeout: 30_000,
					env: isolatedTurboEnvironment(process.env),
				},
			);

		const first = runTurboLint();
		expect(first.status, first.stdout + first.stderr).toBe(0);
		expect(first.stdout).toMatch(/\/\/:lint:markdown: cache miss/);

		const cached = runTurboLint();
		expect(cached.status, cached.stdout + cached.stderr).toBe(0);
		expect(cached.stdout).toMatch(/\/\/:lint:markdown: cache hit/);

		// Root and nested gitignored build, local worktree, and secret files preserve //#lint:markdown cache.
		fixture.write("dist/artifact.js", "export const built = 1;\n");
		fixture.write("packages/example/tsconfig.tsbuildinfo", "{}");
		fixture.write("apps/asset/.authority.json", '{"secret":"ephemeral"}');
		fixture.write(".worktree", "COMPOSE_PROJECT_NAME=local\n");
		fixture.write("apps/example/.env", "SECRET=value\n");
		fixture.write("apps/example/swagger.json", '{"openapi":"3.1.0"}');
		fixture.write("apps/example/.vitest/screenshot.png", "png");
		const ignoredBuildEdit = runTurboLint();
		expect(
			ignoredBuildEdit.status,
			ignoredBuildEdit.stdout + ignoredBuildEdit.stderr,
		).toBe(0);
		expect(ignoredBuildEdit.stdout).toMatch(/\/\/:lint:markdown: cache hit/);

		// Deleting a linked non-Markdown target invalidates cache and reports the broken link.
		rmSync(join(fixture.root, "apps", "example", "src", "linked.ts"));
		const deletedTarget = runTurboLint();
		expect(
			deletedTarget.status,
			deletedTarget.stdout + deletedTarget.stderr,
		).toBe(1);
		expect(deletedTarget.stdout + deletedTarget.stderr).toContain(
			"apps/example/OPERATIONS.md:2: src/linked.ts",
		);
		fixture.write(
			"apps/example/src/linked.ts",
			"export const linked = true;\n",
		);

		// Maintained OPERATIONS.md edit invalidates cache and reports broken link.
		fixture.write(
			"apps/example/OPERATIONS.md",
			"[Broken](../../docs/absent.md)\n",
		);
		const brokenDoc = runTurboLint();
		expect(brokenDoc.status, brokenDoc.stdout + brokenDoc.stderr).toBe(1);
		expect(brokenDoc.stdout + brokenDoc.stderr).toContain(
			"apps/example/OPERATIONS.md:1: ../../docs/absent.md",
		);
		fixture.write(
			"apps/example/OPERATIONS.md",
			["[Target](../../docs/target.md)", "[Linked Source](src/linked.ts)"].join(
				"\n",
			),
		);

		// Hidden .agents/skills edit invalidates cache and reports forbidden skill link.
		fixture.write(
			".agents/skills/wallpaperdb/sample/SKILL.md",
			"# Sample\n[Other](../other/SKILL.md)\n",
		);
		const skillLink = runTurboLint();
		expect(skillLink.status, skillLink.stdout + skillLink.stderr).toBe(1);
		expect(skillLink.stdout + skillLink.stderr).toContain("$other");
		fixture.write(
			".agents/skills/wallpaperdb/sample/SKILL.md",
			"# Sample\nUse $other.\n",
		);

		// skills-lock.json edit invalidates cache when an exemption is removed.
		fixture.write(
			"skills-lock.json",
			JSON.stringify({ version: 1, skills: {} }),
		);
		const lockChange = runTurboLint();
		expect(lockChange.status, lockChange.stdout + lockChange.stderr).toBe(1);
		expect(lockChange.stdout + lockChange.stderr).toContain(
			".agents/skills/engineering/upstream-skill/SKILL.md:1: missing.md",
		);
		fixture.write(
			"skills-lock.json",
			JSON.stringify({
				version: 1,
				skills: {
					"upstream-skill": { source: "example/skills", sourceType: "github" },
				},
			}),
		);
		expect(runTurboLint().status).toBe(0);

		// Editing the checker script itself invalidates //#lint:markdown cache.
		const fixtureChecker = join(
			fixture.root,
			"scripts",
			"check-markdown-links.ts",
		);
		writeFileSync(
			fixtureChecker,
			`${readFileSync(fixtureChecker, "utf8")}\n// cache invalidation probe\n`,
		);
		const checkerChange = runTurboLint();
		expect(
			checkerChange.status,
			checkerChange.stdout + checkerChange.stderr,
		).toBe(0);
		expect(checkerChange.stdout).toMatch(/\/\/:lint:markdown: cache miss/);
	},
);
