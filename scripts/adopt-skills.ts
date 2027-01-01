// Syncs categorized skills in .agents/skills/ for Claude Code (.claude/skills/
// symlinks) and Antigravity (.agents/skills.json category entries) without
// flattening or duplicating the source hierarchy.
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join, posix } from "node:path";
import { errorMessage } from "./lib/errors.ts";

export interface DiscoveredSkill {
	name: string;
	/** POSIX path relative to the repository root, e.g. ".agents/skills/delivery/pr". */
	relativePath: string;
	/** POSIX parent directory relative to the repository root, e.g. ".agents/skills/delivery". */
	parentDir: string;
}

export interface AdoptSkillsResult {
	skills: DiscoveredSkill[];
	claudeCreated: string[];
	claudeUpdated: string[];
	claudeRemoved: string[];
	antigravityUpdated: boolean;
	antigravityEntries: string[];
}

function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function lstatIfExists(path: string): ReturnType<typeof lstatSync> | undefined {
	try {
		return lstatSync(path);
	} catch (caught) {
		if (
			caught instanceof Error &&
			"code" in caught &&
			caught.code === "ENOENT"
		) {
			return undefined;
		}
		throw caught;
	}
}

function collectSkills(
	rootDir: string,
	relativeDir: string,
	discovered: DiscoveredSkill[],
) {
	const absoluteDir = join(rootDir, relativeDir);
	const entries = readdirSync(absoluteDir, { withFileTypes: true }).sort(
		(left, right) => compareStrings(left.name, right.name),
	);
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const childRelative = posix.join(relativeDir, entry.name);
		const childAbsolute = join(rootDir, childRelative);
		if (existsSync(join(childAbsolute, "SKILL.md"))) {
			discovered.push({
				name: basename(childRelative),
				relativePath: childRelative,
				parentDir: relativeDir,
			});
			continue;
		}
		collectSkills(rootDir, childRelative, discovered);
	}
}

function discoverSkills(rootDir: string): DiscoveredSkill[] {
	const skillsRoot = ".agents/skills";
	if (!existsSync(join(rootDir, skillsRoot))) {
		throw new Error(`Skills directory not found: ${skillsRoot}`);
	}
	const discovered: DiscoveredSkill[] = [];
	collectSkills(rootDir, skillsRoot, discovered);

	const byName = new Map<string, DiscoveredSkill>();
	for (const skill of discovered) {
		const existing = byName.get(skill.name);
		if (existing) {
			throw new Error(
				`Duplicate skill name "${skill.name}" in ${existing.relativePath} and ${skill.relativePath}.`,
			);
		}
		byName.set(skill.name, skill);
	}

	return discovered.sort((left, right) =>
		compareStrings(left.name, right.name),
	);
}

function formatAntigravityManifest(directories: readonly string[]): string {
	if (directories.length === 0) {
		return '{\n\t"entries": []\n}\n';
	}
	const lines = directories.map(
		(dir) => `\t\t{ "path": ${JSON.stringify(dir)} }`,
	);
	return `{\n\t"entries": [\n${lines.join(",\n")}\n\t]\n}\n`;
}

export function adoptSkills(rootDir: string): AdoptSkillsResult {
	const skills = discoverSkills(rootDir);
	const claudeSkillsDir = join(rootDir, ".claude/skills");

	const expected = new Map<string, string>();
	for (const skill of skills) {
		expected.set(
			skill.name,
			posix.relative(".claude/skills", skill.relativePath),
		);
	}

	// Validate all target paths before mutating the filesystem so collisions
	// never leave .claude/skills/ or .agents/skills.json partially updated.
	const existingClaudeEntries = new Map<
		string,
		ReturnType<typeof lstatSync> | undefined
	>();
	for (const name of expected.keys()) {
		const existing = lstatIfExists(join(claudeSkillsDir, name));
		if (existing && !existing.isSymbolicLink()) {
			throw new Error(
				`.claude/skills/${name} already exists and is not a symlink; remove or move it before adopting skills.`,
			);
		}
		existingClaudeEntries.set(name, existing);
	}

	mkdirSync(claudeSkillsDir, { recursive: true });

	const claudeCreated: string[] = [];
	const claudeUpdated: string[] = [];
	const claudeRemoved: string[] = [];

	for (const entry of readdirSync(claudeSkillsDir).sort(compareStrings)) {
		if (expected.has(entry)) continue;
		const fullPath = join(claudeSkillsDir, entry);
		if (lstatSync(fullPath).isSymbolicLink()) {
			unlinkSync(fullPath);
			claudeRemoved.push(entry);
		}
	}

	for (const [name, target] of expected) {
		const linkPath = join(claudeSkillsDir, name);
		const existing = existingClaudeEntries.get(name);
		if (!existing) {
			symlinkSync(target, linkPath, "dir");
			claudeCreated.push(name);
			continue;
		}
		if (readlinkSync(linkPath) !== target) {
			unlinkSync(linkPath);
			symlinkSync(target, linkPath, "dir");
			claudeUpdated.push(name);
		}
	}

	const antigravityEntries = [
		...new Set(
			skills
				.map((skill) => skill.parentDir)
				.filter((dir) => dir !== ".agents/skills"),
		),
	].sort(compareStrings);
	const manifestPath = join(rootDir, ".agents/skills.json");
	const nextManifest = formatAntigravityManifest(antigravityEntries);
	const currentManifest = existsSync(manifestPath)
		? readFileSync(manifestPath, "utf8")
		: undefined;
	const antigravityUpdated = currentManifest !== nextManifest;
	if (antigravityUpdated) {
		writeFileSync(manifestPath, nextManifest, "utf8");
	}

	return {
		skills,
		claudeCreated,
		claudeUpdated,
		claudeRemoved,
		antigravityUpdated,
		antigravityEntries,
	};
}

function main() {
	const result = adoptSkills(process.cwd());
	console.log(
		`Adopted ${result.skills.length} skills from .agents/skills/:\n` +
			`  claude-code: ${result.claudeCreated.length} created, ${result.claudeUpdated.length} updated, ${result.claudeRemoved.length} removed (.claude/skills/)\n` +
			`  antigravity: ${result.antigravityUpdated ? "updated" : "up to date"} (${result.antigravityEntries.length} category entries in .agents/skills.json)`,
	);
}

if (import.meta.main) {
	try {
		main();
	} catch (caught) {
		console.error(`adopt-skills failed: ${errorMessage(caught)}`);
		process.exitCode = 1;
	}
}
