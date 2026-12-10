import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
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
	"reports invalid skills-lock.json files and handles flat skill directories and missing skill paths",
	functionalDetailTests,
	(t) => {
		const invalidJsonFixture = createFixture(t);
		invalidJsonFixture.write("skills-lock.json", "{not valid json");
		expect(repositoryMarkdownLinkErrors(invalidJsonFixture.root)).toEqual([
			"skills-lock.json: invalid JSON",
		]);

		const invalidShapeFixture = createFixture(t);
		invalidShapeFixture.write(
			"skills-lock.json",
			JSON.stringify({ version: 1, skills: [] }),
		);
		expect(repositoryMarkdownLinkErrors(invalidShapeFixture.root)).toEqual([
			'skills-lock.json: expected a JSON object with a "skills" object',
		]);

		const flatFixture = createFixture(t);
		flatFixture.write(
			"skills-lock.json",
			JSON.stringify({
				version: 1,
				skills: {
					"upstream-flat": { source: "example/skills", sourceType: "github" },
				},
			}),
		);
		flatFixture.write(
			".agents/skills/upstream-flat/SKILL.md",
			"[Broken](missing.md)\n",
		);
		flatFixture.write(".agents/skills/local-flat/SKILL.md", "# Local Flat\n");
		flatFixture.write(
			"docs/guide.md",
			[
				"[Flat Skill](../.agents/skills/local-flat/SKILL.md)",
				"[Flat Dir](../.agents/skills/local-flat/)",
				"[Missing Skill](../.agents/skills/wallpaperdb/nonexistent/SKILL.md)",
			].join("\n"),
		);
		expect(repositoryMarkdownLinkErrors(flatFixture.root)).toEqual([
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
