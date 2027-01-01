import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, type TestContext, test } from "vitest";
import { adoptSkills } from "./adopt-skills.ts";
import { commandTests, packageInterfaceTests } from "./test-tags.ts";

const adoptSkillsScript = resolve(import.meta.dirname, "adopt-skills.ts");

function skillRepoFixture(t: TestContext & object) {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-adopt-skills-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, ".agents/skills"), { recursive: true });
	return {
		root,
		addSkill(relativePath: string) {
			const dir = join(root, ".agents/skills", relativePath);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "SKILL.md"), `# ${relativePath}\n`);
		},
	};
}

test(
	"adopts categorized skills for Claude Code and Antigravity without flattening",
	packageInterfaceTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		fixture.addSkill("delivery/implement");
		fixture.addSkill("engineering/tdd");
		fixture.addSkill("wallpaperdb/boat");

		const first = adoptSkills(fixture.root);
		expect(first.skills.map((skill) => skill.name)).toStrictEqual([
			"boat",
			"implement",
			"tdd",
		]);
		expect(first.claudeCreated).toStrictEqual(["boat", "implement", "tdd"]);
		expect(first.claudeUpdated).toStrictEqual([]);
		expect(first.claudeRemoved).toStrictEqual([]);
		expect(first.antigravityUpdated).toBe(true);

		expect(readlinkSync(join(fixture.root, ".claude/skills/implement"))).toBe(
			"../../.agents/skills/delivery/implement",
		);
		expect(readlinkSync(join(fixture.root, ".claude/skills/tdd"))).toBe(
			"../../.agents/skills/engineering/tdd",
		);
		expect(readlinkSync(join(fixture.root, ".claude/skills/boat"))).toBe(
			"../../.agents/skills/wallpaperdb/boat",
		);
		expect(existsSync(join(fixture.root, ".agents/skills/implement"))).toBe(
			false,
		);
		expect(
			readFileSync(join(fixture.root, ".agents/skills.json"), "utf8"),
		).toBe(
			'{\n\t"entries": [\n\t\t{ "path": ".agents/skills/delivery" },\n\t\t{ "path": ".agents/skills/engineering" },\n\t\t{ "path": ".agents/skills/wallpaperdb" }\n\t]\n}\n',
		);

		const second = adoptSkills(fixture.root);
		expect(second.claudeCreated).toStrictEqual([]);
		expect(second.claudeUpdated).toStrictEqual([]);
		expect(second.claudeRemoved).toStrictEqual([]);
		expect(second.antigravityUpdated).toBe(false);
	},
);

test(
	"updates moved skill symlinks and prunes stale symlinks while keeping non-symlink files",
	packageInterfaceTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		fixture.addSkill("delivery/review");
		mkdirSync(join(fixture.root, ".claude/skills"), { recursive: true });
		symlinkSync(
			"../../.agents/skills/engineering/review",
			join(fixture.root, ".claude/skills/review"),
			"dir",
		);
		symlinkSync(
			"../../.agents/skills/delivery/removed",
			join(fixture.root, ".claude/skills/removed"),
			"dir",
		);
		writeFileSync(join(fixture.root, ".claude/skills/.keep"), "");

		const result = adoptSkills(fixture.root);
		expect(result.claudeUpdated).toStrictEqual(["review"]);
		expect(result.claudeRemoved).toStrictEqual(["removed"]);
		expect(readlinkSync(join(fixture.root, ".claude/skills/review"))).toBe(
			"../../.agents/skills/delivery/review",
		);
		expect(existsSync(join(fixture.root, ".claude/skills/removed"))).toBe(
			false,
		);
		expect(lstatSync(join(fixture.root, ".claude/skills/.keep")).isFile()).toBe(
			true,
		);
	},
);

test(
	"rejects duplicate skill names across categories",
	packageInterfaceTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		fixture.addSkill("delivery/shared");
		fixture.addSkill("engineering/shared");

		expect(() => adoptSkills(fixture.root)).toThrow(
			/Duplicate skill name "shared"/,
		);
	},
);

test(
	"rejects non-symlink collisions in .claude/skills without mutating earlier entries or the manifest",
	packageInterfaceTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		fixture.addSkill("delivery/a-new");
		fixture.addSkill("delivery/z-collide");
		mkdirSync(join(fixture.root, ".claude/skills/z-collide"), {
			recursive: true,
		});
		symlinkSync(
			"../../.agents/skills/delivery/a-stale",
			join(fixture.root, ".claude/skills/a-stale"),
			"dir",
		);

		expect(() => adoptSkills(fixture.root)).toThrow(
			/\.claude\/skills\/z-collide already exists and is not a symlink/,
		);
		expect(
			lstatSync(join(fixture.root, ".claude/skills/a-stale")).isSymbolicLink(),
		).toBe(true);
		expect(existsSync(join(fixture.root, ".claude/skills/a-new"))).toBe(false);
		expect(existsSync(join(fixture.root, ".agents/skills.json"))).toBe(false);
	},
);

test(
	"rejects a repository without .agents/skills",
	packageInterfaceTests,
	(t) => {
		const root = mkdtempSync(join(tmpdir(), "wallpaperdb-adopt-skills-empty-"));
		t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));

		expect(() => adoptSkills(root)).toThrow(
			/Skills directory not found: \.agents\/skills/,
		);
	},
);

test(
	"writes an empty Antigravity manifest when no categorized skills exist",
	packageInterfaceTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		mkdirSync(join(fixture.root, ".agents/skills/empty-category"), {
			recursive: true,
		});

		const result = adoptSkills(fixture.root);
		expect(result.skills).toStrictEqual([]);
		expect(result.antigravityEntries).toStrictEqual([]);
		expect(result.antigravityUpdated).toBe(true);
		expect(
			readFileSync(join(fixture.root, ".agents/skills.json"), "utf8"),
		).toBe('{\n\t"entries": []\n}\n');
	},
);

test(
	"links flat root-level skills for Claude Code without adding .agents/skills to skills.json",
	packageInterfaceTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		fixture.addSkill("root-skill");
		fixture.addSkill("delivery/nested-skill");

		const result = adoptSkills(fixture.root);
		expect(result.claudeCreated).toStrictEqual(["nested-skill", "root-skill"]);
		expect(readlinkSync(join(fixture.root, ".claude/skills/root-skill"))).toBe(
			"../../.agents/skills/root-skill",
		);
		expect(result.antigravityEntries).toStrictEqual([
			".agents/skills/delivery",
		]);
		expect(
			readFileSync(join(fixture.root, ".agents/skills.json"), "utf8"),
		).toBe(
			'{\n\t"entries": [\n\t\t{ "path": ".agents/skills/delivery" }\n\t]\n}\n',
		);
	},
);

test(
	"shrinks .agents/skills.json when a category is removed",
	packageInterfaceTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		fixture.addSkill("delivery/implement");
		fixture.addSkill("engineering/tdd");
		adoptSkills(fixture.root);

		rmSync(join(fixture.root, ".agents/skills/engineering"), {
			recursive: true,
			force: true,
		});

		const result = adoptSkills(fixture.root);
		expect(result.claudeRemoved).toStrictEqual(["tdd"]);
		expect(result.antigravityUpdated).toBe(true);
		expect(result.antigravityEntries).toStrictEqual([
			".agents/skills/delivery",
		]);
		expect(
			readFileSync(join(fixture.root, ".agents/skills.json"), "utf8"),
		).toBe(
			'{\n\t"entries": [\n\t\t{ "path": ".agents/skills/delivery" }\n\t]\n}\n',
		);
	},
);

test(
	"CLI entrypoint prints an adoption summary and exits 0 on success",
	commandTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		fixture.addSkill("delivery/implement");

		const result = spawnSync(process.execPath, [adoptSkillsScript], {
			cwd: fixture.root,
			encoding: "utf8",
		});

		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("Adopted 1 skills from .agents/skills/:");
		expect(result.stdout).toContain(
			"claude-code: 1 created, 0 updated, 0 removed",
		);
		expect(result.stdout).toContain(
			"antigravity: updated (1 category entries in .agents/skills.json)",
		);
		expect(readlinkSync(join(fixture.root, ".claude/skills/implement"))).toBe(
			"../../.agents/skills/delivery/implement",
		);
	},
);

test(
	"CLI entrypoint reports errors to stderr and exits 1 on failure",
	commandTests,
	(t) => {
		const root = mkdtempSync(join(tmpdir(), "wallpaperdb-adopt-skills-cli-"));
		t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));

		const result = spawnSync(process.execPath, [adoptSkillsScript], {
			cwd: root,
			encoding: "utf8",
		});

		expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			"adopt-skills failed: Skills directory not found: .agents/skills",
		);
	},
);
