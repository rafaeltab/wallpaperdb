import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const formatter = fileURLToPath(
	new URL("../src/mutation-ci-summary.jq", import.meta.url),
);

const unselectedWorkspace = {
	workspace: "apps/gateway",
	eligibleSourceFiles: 0,
	processed: 0,
	total: 0,
	complete: true,
	counts: {},
	pending: 0,
	errors: 0,
};

function render(report: unknown, outcomeOnly = false) {
	const result = spawnSync(
		"jq",
		["-er", "--argjson", "outcomeOnly", String(outcomeOnly), "-f", formatter],
		{ input: JSON.stringify(report), encoding: "utf8", timeout: 5000 },
	);
	if (result.error) throw result.error;
	return result;
}

test("reports survivors within the selected scope, including a real zero", () => {
	const result = render({
		outcome: "completed",
		scope: "changed",
		inputIdentity: "saved-input-identity",
		checkpointSaved: true,
		workspaces: [{ workspace: "apps/unrelated", counts: { Survived: 12 } }],
		selectedWorkspaces: [
			{
				workspace: "packages/auth",
				eligibleSourceFiles: 1,
				processed: 4,
				total: 4,
				complete: true,
				counts: { Survived: 3, NoCoverage: 1 },
				pending: 0,
				errors: 0,
			},
			{
				workspace: "packages/events",
				eligibleSourceFiles: 1,
				processed: 8,
				total: 8,
				complete: true,
				counts: { Killed: 8 },
				pending: 0,
				errors: 0,
			},
		],
	});
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain(
		"| packages/auth | Complete | 3 | 1 | 4 / 4 | 0 | 0 |",
	);
	expect(result.stdout).toContain(
		"| packages/events | Complete | 0 | 0 | 8 / 8 | 0 | 0 |",
	);
	expect(result.stdout).not.toContain("unrelated");
	expect(result.stdout).toContain("Scope **changed**");
	expect(result.stdout).toContain("Input identity `saved-input-identity`");
	expect(result.stdout).toContain("Checkpoint saved");
});

test("shows partial survivors and missing results after a failed analysis", () => {
	const result = render({
		outcome: "failed",
		selectedWorkspaces: [
			{
				workspace: "apps/gateway",
				eligibleSourceFiles: 3,
				processed: 2,
				total: 7,
				complete: false,
				counts: { Survived: 2 },
				pending: 5,
				errors: 0,
			},
			{
				workspace: "apps/ingestor",
				eligibleSourceFiles: 1,
				processed: 0,
				total: 0,
				complete: false,
				counts: {},
				pending: 0,
				errors: 0,
				preparation: { outcome: "failed", error: "Could not start build" },
			},
		],
		stages: [
			{
				workspace: "apps/gateway",
				suite: "unit",
				outcome: "failed",
				diagnostic: "Dry run failed",
				selectedTests: 15,
			},
		],
	});
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain(
		"| apps/gateway | Incomplete | 2 observed | 0 observed | 2 / 7 | 5 | 0 |",
	);
	expect(result.stdout).toContain(
		"| apps/ingestor | Preparation failed | Unavailable | Unavailable | 0 / 0 | 0 | 0 |",
	);
	expect(result.stdout).toContain("Could not start build");
	expect(result.stdout).toContain("apps/gateway/unit");
	expect(result.stdout).toContain("Dry run failed");
	expect(result.stdout).toContain("15 coverage-selected test invocations");
});

test("reports when there are no eligible source changes", () => {
	const result = render({
		outcome: "no-changes",
		selectedWorkspaces: [unselectedWorkspace],
	});
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain(
		"No eligible workspace sources were selected.",
	);
	expect(result.stdout).not.toContain("apps/gateway");
});

test("reads the outcome needed by CI status handling from a valid report", () => {
	const result = render(
		{
			outcome: "incomplete",
			selectedWorkspaces: [
				{ ...unselectedWorkspace, eligibleSourceFiles: 1, complete: false },
			],
		},
		true,
	);
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout.trim()).toBe("incomplete");
});

test.each([
	{ outcome: "no-changes" },
	{ outcome: "no-changes", selectedWorkspaces: [{}] },
	{
		outcome: "completed",
		selectedWorkspaces: [
			{ ...unselectedWorkspace, eligibleSourceFiles: 1, counts: undefined },
		],
	},
	{
		outcome: "success",
		selectedWorkspaces: [unselectedWorkspace],
	},
])(
	"rejects malformed reports for rendering and status handling %#",
	(report) => {
		expect(render(report).status).not.toBe(0);
		expect(render(report, true).status).not.toBe(0);
	},
);
