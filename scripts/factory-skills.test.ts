import { globSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("factory prompt skills resolve to unique repository skills", () => {
	const cwd = fileURLToPath(new URL("../", import.meta.url));
	const read = (file: string) => readFileSync(join(cwd, file), "utf8");
	const skills = new Set<string>();
	for (const file of globSync(".agents/skills/**/SKILL.md", { cwd })) {
		const manifest = read(file);
		const name = basename(dirname(file));
		expect(/^name: ([\w-]+)$/m.exec(manifest)?.[1], file).toBe(name);
		expect(file.split("/"), file).toHaveLength(5);
		expect(skills.has(name), file).toBe(false);
		expect(read(join(dirname(file), "agents/openai.yaml")), file).toMatch(
			/^policy:\r?\n[ \t]+allow_implicit_invocation: false$/m,
		);
		skills.add(name);
	}

	const sources = globSync("apps/factory/src/adapters/t3/**/*.ts", { cwd });
	expect(sources.length).toBeGreaterThan(0);
	for (const file of [
		...sources,
		...globSync(".agents/skills/**/*.md", { cwd }),
	]) {
		const source = read(file);
		for (const match of source.matchAll(/\$([a-z][a-z-]+)\b/g)) {
			expect(skills.has(match[1]), `${file} references ${match[0]}`).toBe(true);
		}
	}
});
