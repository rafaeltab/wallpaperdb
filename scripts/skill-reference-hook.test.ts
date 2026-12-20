import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type TestContext } from "vitest";
import { serviceCompositionTests } from "./test-tags.ts";

const hookScript = resolve(import.meta.dirname, "skill-reference-hook.ts");

function projectWithSkills(t: TestContext, skills: string[]) {
	const project = mkdtempSync(join(tmpdir(), "skill-reference-hook-"));
	t.onTestFinished(() => rmSync(project, { recursive: true, force: true }));
	const skillsDirectory = join(project, ".claude", "skills");
	mkdirSync(skillsDirectory, { recursive: true });
	for (const skill of skills) {
		const target = join(project, ".agents", "skills", skill);
		mkdirSync(target, { recursive: true });
		symlinkSync(target, join(skillsDirectory, skill));
	}
	return project;
}

function runHook(
	project: string,
	toolName: string,
	toolInput: Record<string, unknown>,
) {
	const result = spawnSync(process.execPath, [hookScript], {
		input: JSON.stringify({
			hook_event_name: "PreToolUse",
			tool_name: toolName,
			tool_input: toolInput,
		}),
		env: { ...process.env, CLAUDE_PROJECT_DIR: project },
		encoding: "utf8",
	});
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	return result.stdout === "" ? undefined : JSON.parse(result.stdout);
}

function denial(reason: string) {
	return {
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: reason,
		},
	};
}

const messageTools: [string, (text: string) => Record<string, unknown>][] = [
	["mcp__t3-code__t3_thread_send", (message) => ({ threadId: "t", message })],
	["mcp__t3-code__t3_thread_launch", (prompt) => ({ prompt })],
	[
		"mcp__t3-code__create_threads",
		(prompt) => ({ threads: [{ title: "x", prompt }] }),
	],
	["mcp__t3-code__delegate_task", (task) => ({ task })],
	["SendMessage", (message) => ({ to: "agent", message })],
	["Agent", (prompt) => ({ description: "x", prompt })],
];

test.for(messageTools)(
	"blocks %s when its text references a skill with a slash",
	serviceCompositionTests,
	([toolName, input], t) => {
		const project = projectWithSkills(t, ["boat", "do-work"]);

		expect(
			runHook(
				project,
				toolName,
				input("Use /boat for make ci, then /do-work."),
			),
		).toStrictEqual(
			denial(
				"Skills load in another agent only when written as $<skill>. Write $boat instead of /boat, $do-work instead of /do-work.",
			),
		);
	},
);

test.for([
	"Use $boat for make ci.",
	"Read .claude/skills/boat/SKILL.md first.",
	"See https://example.com/boat and https://example.com/do-work?x=1.",
	"See https://example.com/?next=/boat&then=/do-work#/boat.",
	"Open /home/me/boat or ./boat or ../do-work or ~/boat.",
	"Run /boatyard, /boat-start and /boat.md.",
	"Run /unknown-skill.",
])(
	"allows a message without a slash skill reference: %s",
	serviceCompositionTests,
	(message, t) => {
		const project = projectWithSkills(t, ["boat", "do-work"]);

		expect(
			runHook(project, "mcp__t3-code__t3_thread_send", { message }),
		).toBeUndefined();
	},
);

test.for(["/boat", "(/boat)", "`/boat`", "Finish with /boat.", "a\n/boat\nb"])(
	"blocks a slash skill reference wherever it stands as a word: %j",
	serviceCompositionTests,
	(message, t) => {
		const project = projectWithSkills(t, ["boat"]);

		expect(
			runHook(project, "SendMessage", { to: "agent", message }),
		).toStrictEqual(
			denial(
				"Skills load in another agent only when written as $<skill>. Write $boat instead of /boat.",
			),
		);
	},
);

test(
	"covers each skill folder without listing skills in the hook",
	serviceCompositionTests,
	(t) => {
		const project = projectWithSkills(t, ["brand-new-skill"]);

		expect(
			runHook(project, "Agent", { prompt: "Use /brand-new-skill." }),
		).toStrictEqual(
			denial(
				"Skills load in another agent only when written as $<skill>. Write $brand-new-skill instead of /brand-new-skill.",
			),
		);
	},
);

test("leaves calls to other tools alone", serviceCompositionTests, (t) => {
	const project = projectWithSkills(t, ["boat"]);

	expect(runHook(project, "Bash", { command: "echo /boat" })).toBeUndefined();
});
