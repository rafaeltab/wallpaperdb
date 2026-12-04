import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export function checkSkillLayout(root: string) {
	const byName = new Map<string, string>();
	const errors: string[] = [];
	for (const entry of readdirSync(root, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (!entry.isFile() || entry.name !== "SKILL.md") continue;
		const filename = join(entry.parentPath, entry.name);
		const path = relative(root, filename);
		const parts = path.split(/[\\/]/);
		const source = readFileSync(filename, "utf8");
		const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1];
		const name = /^name:[ \t]*(["']?)([a-z0-9-]+)\1[ \t]*\r?$/m.exec(
			header ?? "",
		)?.[2];
		if (!name || parts.length !== 3 || name !== parts[1]) {
			errors.push(
				`${path}: use <category>/<name>/SKILL.md with matching frontmatter name`,
			);
			continue;
		}
		const previous = byName.get(name);
		if (previous)
			errors.push(
				`${path}: skill name "${name}" is already used by ${previous}`,
			);
		else byName.set(name, path);

		const metadata = join(entry.parentPath, "agents", "openai.yaml");
		const config = existsSync(metadata) ? readFileSync(metadata, "utf8") : "";
		if (
			!/^policy:\r?\n {2}allow_implicit_invocation: false[ \t]*\r?$/m.test(
				config,
			)
		)
			errors.push(
				`${relative(root, metadata)}: set policy.allow_implicit_invocation to false`,
			);
	}
	return errors.sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const root = fileURLToPath(new URL("../.agents/skills/", import.meta.url));
	const errors = checkSkillLayout(root);
	if (errors.length) {
		console.error(errors.join("\n"));
		process.exitCode = 1;
	}
}
