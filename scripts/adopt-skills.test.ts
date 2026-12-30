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
import { join } from "node:path";
import { expect, type TestContext, test } from "vitest";
import { adoptSkills } from "./adopt-skills.ts";
import { packageInterfaceTests } from "./test-tags.ts";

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
		);
		symlinkSync(
			"../../.agents/skills/delivery/removed",
			join(fixture.root, ".claude/skills/removed"),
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
	"refuses to overwrite a non-symlink entry in .claude/skills",
	packageInterfaceTests,
	(t) => {
		const fixture = skillRepoFixture(t);
		fixture.addSkill("delivery/implement");
		mkdirSync(join(fixture.root, ".claude/skills/implement"), {
			recursive: true,
		});

		expect(() => adoptSkills(fixture.root)).toThrow(
			/\.claude\/skills\/implement already exists and is not a symlink/,
		);
	},
);
