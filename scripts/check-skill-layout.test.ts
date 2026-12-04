import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { checkSkillLayout } from "./check-skill-layout.ts";

test("skill layout accepts distinct names and rejects duplicates and misplaced entries", ({
	onTestFinished,
}) => {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-skills-"));
	onTestFinished(() => rmSync(root, { force: true, recursive: true }));
	const skill = (path: string, name: string) => {
		const filename = join(root, path, "SKILL.md");
		const metadata = join(dirname(filename), "agents");
		mkdirSync(metadata, { recursive: true });
		writeFileSync(
			join(metadata, "openai.yaml"),
			"policy:\n  allow_implicit_invocation: false\n",
		);
		writeFileSync(
			filename,
			`---\nname: ${name}\ndescription: An example.\n---\n`,
		);
	};
	skill("engineering/review", "review");
	skill("wallpaperdb/publish", "publish");
	expect(checkSkillLayout(root)).toEqual([]);

	skill("misc/review", "review");
	skill("misc/verify", "mismatched");
	skill("uncategorized", "uncategorized");
	const errors = checkSkillLayout(root);
	expect(errors).toHaveLength(3);
	expect(errors).toEqual(
		expect.arrayContaining([
			expect.stringContaining("misc/verify/SKILL.md: use"),
			expect.stringContaining('skill name "review" is already used'),
			expect.stringContaining("uncategorized/SKILL.md: use"),
		]),
	);
});

test("skill layout requires an explicit opt-in invocation policy", ({
	onTestFinished,
}) => {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-skills-"));
	onTestFinished(() => rmSync(root, { force: true, recursive: true }));
	const skill = join(root, "engineering", "review");
	mkdirSync(join(skill, "agents"), { recursive: true });
	writeFileSync(
		join(skill, "SKILL.md"),
		"---\nname: review\ndescription: Review a change.\n---\n",
	);
	const metadata = join(skill, "agents", "openai.yaml");
	writeFileSync(metadata, "interface:\n  display_name: Review\n");
	expect(checkSkillLayout(root)).toEqual([
		expect.stringContaining(
			"agents/openai.yaml: set policy.allow_implicit_invocation to false",
		),
	]);
});
