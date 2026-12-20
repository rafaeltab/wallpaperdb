import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const messageTools =
	/^(SendMessage|Agent|mcp__.+__(t3_thread_send|t3_thread_launch|create_threads|delegate_task))$/;

function texts(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (value !== null && typeof value === "object")
		return Object.values(value).flatMap(texts);
	return [];
}

function slashSkillReferences(text: string, skills: Set<string>) {
	// A slash that follows a path or URL character, or a name that continues
	// into a path, file extension or longer word, isn't a skill reference.
	return [
		...text
			.replace(/\S+:\/\/\S*/g, " ")
			.matchAll(/(?<![\w.$/:~@-])\/([\w-]+)(?![\w-]|\/|\.\w)/g),
	].flatMap(([, name]) =>
		name !== undefined && skills.has(name) ? [name] : [],
	);
}

const input = JSON.parse(readFileSync(0, "utf8"));
if (messageTools.test(input.tool_name)) {
	const projectDirectory = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
	const skills = new Set(
		readdirSync(join(projectDirectory, ".claude", "skills")),
	);
	const referenced = [
		...new Set(
			texts(input.tool_input).flatMap((text) =>
				slashSkillReferences(text, skills),
			),
		),
	];
	if (referenced.length > 0) {
		const replacements = referenced
			.map((skill) => `$${skill} instead of /${skill}`)
			.join(", ");
		process.stdout.write(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: `Skills load in another agent only when written as $<skill>. Write ${replacements}.`,
				},
			}),
		);
	}
}
