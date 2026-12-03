import { afterEach, expect, test, vi } from "vitest";
import {
	mkdtempSync,
	mkdirSync,
	rmSync,
	writeFileSync,
	readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
	checkpointDirectory,
	importCheckpoint,
	publishCheckpoint,
	restoreScheduling,
	validateCheckpoint,
} from "../src/lib/mutation-checkpoint.ts";
import {
	git,
	mutationContext,
	publishBaseline,
	restoreBaseline,
	validateReport,
} from "../src/lib/mutation-state.ts";
import {
	downloadBaseline,
	downloadBaselineCancellable,
	downloadCheckpoint,
} from "../src/lib/mutation-remote.ts";
import type { MutationReport, SuiteConfig } from "../src/lib/mutation-types.ts";

const workspace = "packages/example";
const source = "src/index.ts";
const stage = `${workspace}:unit`;
const defaultConfig = { sourceFiles: [source] };
let root: string | undefined;

afterEach(() => {
	vi.unstubAllEnvs();
	if (root) rmSync(root, { force: true, recursive: true });
	root = undefined;
});

function write(root: string, file: string, contents: string) {
	const path = join(root, file);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
}

function checkout() {
	root = mkdtempSync(join(tmpdir(), "mutation-checkpoint-test-"));
	git(root, "init", "-q");
	write(root, ".gitignore", "reports/\n");
	write(root, "package.json", '{"name":"root"}');
	write(
		root,
		`${workspace}/package.json`,
		'{"name":"example", "dependencies":{"dep":"workspace:*"}}',
	);
	write(root, "packages/dep/package.json", '{"name":"dep"}');
	write(root, "packages/dep/src/index.ts", "export const value = true;");
	write(root, `${workspace}/${source}`, "export const flags = [true, false];");
	git(root, "add", ".");
	git(
		root,
		"-c",
		"user.name=Mutation Tests",
		"-c",
		"user.email=mutation@example.test",
		"-c",
		"commit.gpgSign=false",
		"commit",
		"-qm",
		"fixture",
	);
	return root;
}

function report(...mutations: [string, number, boolean?][]): MutationReport {
	return {
		schemaVersion: "1.0",
		files: {
			[source]: {
				source: "export const flags = [true, false];",
				mutants: mutations.map(([status, column, isStatic]) => ({
					id: "native-id",
					mutatorName: "BooleanLiteral",
					location: {
						start: { line: 1, column },
						end: { line: 1, column: column + 1 },
					},
					status,
					testsCompleted: 1,
					static: isStatic,
				})),
			},
		},
		testFiles: {},
	};
}

function statuses(baseline: ReturnType<typeof restoreBaseline>) {
	return baseline?.report.files[source].mutants
		.map((mutant) => mutant.status)
		.sort();
}

test("unions same-input snapshots from separate writers and ignores corrupt snapshots", () => {
	const repo = checkout();
	const context = mutationContext(repo, workspace, "unit", defaultConfig);
	publishBaseline(context, report(["Killed", 1], ["Pending", 2]), {
		discovery: { files: [source, "src/other.ts"], selected: [source] },
	});
	publishBaseline(context, report(["Pending", 1], ["Survived", 2]), {
		discovery: { files: [source, "src/other.ts"], selected: ["src/other.ts"] },
	});
	writeFileSync(join(context.cacheDirectory, "corrupt.json"), "not JSON");
	const baseline = restoreBaseline(context);
	expect(statuses(baseline)).toEqual(["Killed", "Survived"]);
	expect(new Set(baseline?.discovery?.selected)).toEqual(
		new Set([source, "src/other.ts"]),
	);
	expect(baseline?.report.projectRoot).toBe(join(repo, workspace));
});

test("stale source results are present as evidence but unavailable to native execution", () => {
	const repo = checkout();
	const original = mutationContext(repo, workspace, "unit", defaultConfig);
	publishBaseline(original, report(["Killed", 1, true], ["Survived", 2]));
	write(repo, `${workspace}/${source}`, "export const flags = [false];");
	const changed = mutationContext(repo, workspace, "unit", defaultConfig);
	expect(changed.key).toBe(original.key);
	expect(changed.inputDigest).not.toBe(original.inputDigest);
	expect(statuses(restoreBaseline(changed))).toEqual(["Survived"]);
	expect(statuses(restoreBaseline(changed, { forExecution: true }))).toEqual(
		[],
	);
	publishBaseline(changed, report(["CompileError", 1], ["Survived", 2]));
	expect(statuses(restoreBaseline(changed))).toEqual([
		"CompileError",
		"Survived",
	]);
	expect(statuses(restoreBaseline(changed, { forExecution: true }))).toEqual([
		"Survived",
	]);
	write(repo, "packages/dep/src/index.ts", "export const value = false;");
	const changedDependency = mutationContext(
		repo,
		workspace,
		"unit",
		defaultConfig,
	);
	expect(changedDependency.key).not.toBe(changed.key);
	expect(restoreBaseline(changedDependency)).toBeNull();
});

test("pending evidence from a different provenance cannot replace stale terminal evidence", () => {
	const repo = checkout();
	const context = mutationContext(repo, workspace, "unit", defaultConfig);
	publishBaseline(context, report(["Killed", 1]), {
		provenance: { [source]: "a".repeat(64) },
	});
	publishBaseline(context, report(["Pending", 1]), {
		provenance: { [source]: "b".repeat(64) },
	});
	const baseline = restoreBaseline(context);
	expect(statuses(baseline)).toEqual(["Killed"]);
	expect(baseline?.provenance?.[source]).toBe("a".repeat(64));
});

test.each(["../outside.ts", "/absolute.ts", "src\\windows.ts"])(
	"rejects unsafe portable paths: %s",
	(path) => {
		const result = report(["Pending", 1]);
		result.files[path] = result.files[source];
		expect(() => validateReport(result)).toThrow("Unsafe report path");
	},
);

test("rejects an inverted mutant range", () => {
	const result = report(["Survived", 2]);
	const [mutant] = result.files[source].mutants;
	mutant.location.end.column = 1;
	expect(() => validateReport(result)).toThrow("Invalid mutant identity");
});

test("rejects a survivor with no executed tests", () => {
	const result = report(["Survived", 2]);
	result.files[source].mutants[0].testsCompleted = 0;
	expect(() => validateReport(result)).toThrow(
		"Surviving mutation ran zero tests",
	);
});

test("rejects an inverted test range", () => {
	const result = report(["Survived", 2]);
	result.testFiles["test/index.test.ts"] = {
		source: "test",
		tests: [
			{
				id: "0",
				name: "fixture",
				location: {
					start: { line: 2, column: 1 },
					end: { line: 1, column: 1 },
				},
			},
		],
	};
	expect(() => validateReport(result)).toThrow("Invalid test identity");
});

test("exports a portable repository checkpoint and restores a valid cursor after a corrupt write", () => {
	const repo = checkout();
	const context = mutationContext(repo, workspace, "unit", defaultConfig);
	publishBaseline(context, report(["Killed", 1]));
	const scheduling = {
		cursor: stage,
		attempts: { [stage]: { inputDigest: context.inputDigest, noProgress: 1 } },
	};
	const exported = join(repo, "reports", "checkpoint.json");
	publishCheckpoint(repo, [{ id: stage, context }], scheduling, exported);
	const saved = JSON.parse(readFileSync(exported, "utf8"));
	expect(saved.stages[stage].report.projectRoot).toBeUndefined();
	writeFileSync(join(checkpointDirectory(repo), "zzz.json"), "invalid");
	expect(restoreScheduling(repo)).toEqual(scheduling);
	rmSync(context.cacheDirectory, { recursive: true });
	expect(
		importCheckpoint(repo, [{ id: stage, context }], exported),
	).toMatchObject({ importedStages: 1 });
	expect(statuses(restoreBaseline(context))).toEqual(["Killed"]);
});

test("discards invalid cursor attempts rather than trusting their resume state", () => {
	const invalid = {
		version: 1,
		stages: {},
		scheduling: {
			cursor: null,
			attempts: { [stage]: { inputDigest: "a".repeat(64), noProgress: -1 } },
		},
	};
	expect(() => validateCheckpoint(invalid)).toThrow(
		"Invalid checkpoint scheduling attempt",
	);
});

test.each<SuiteConfig>([
	{ externalInputs: ["../outside.ts"] },
	{ externalInputs: ["src/missing.ts"] },
])("rejects unsafe or missing external inputs: %o", (config) => {
	const repo = checkout();
	expect(() => mutationContext(repo, workspace, "unit", config)).toThrow(
		"Invalid external mutation input",
	);
});

function installArtifactFixture(repo: string) {
	const bin = join(repo, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "gh"),
		`#!/bin/sh
case "$1/$2" in
repo/view) printf '%s\\n' '{"defaultBranchRef":{"name":"main"}}' ;;
run/list)
  if [ "$5" != "--branch" ] || [ "$6" != "main" ] || [ "$8" != "success" ]; then exit 3; fi
  case "\${10}" in
  schedule) printf '%s\\n' '[{"databaseId":10,"createdAt":"2026-01-03T00:00:00.000Z","event":"schedule"},{"databaseId":50,"createdAt":"2026-01-05T00:00:00.000Z","event":"pull_request"}]' ;;
  workflow_dispatch) printf '%s\\n' '[{"databaseId":20,"createdAt":"2026-01-02T00:00:00.000Z","event":"workflow_dispatch"}]' ;;
  push) printf '%s\\n' '[{"databaseId":30,"createdAt":"2026-01-01T00:00:00.000Z","event":"push"}]' ;;
  *) exit 4 ;;
  esac ;;
run/download)
  printf '%s\\n' "$3" >> .git/downloads.log
  mkdir -p "$7"
  cp ".git/fixture-$3.json" "$7/checkpoint.json" ;;
*) exit 5 ;;
esac
`,
		{ mode: 0o755 },
	);
	vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

test("imports compatible stages across trusted artifacts, ranking newest valid scheduling first", async () => {
	const repo = checkout();
	const unit = mutationContext(repo, workspace, "unit", defaultConfig);
	const integration = mutationContext(
		repo,
		workspace,
		"integration",
		defaultConfig,
	);
	const jobs = [
		{ id: stage, context: unit },
		{ id: `${workspace}:integration`, context: integration },
	];
	publishBaseline(unit, report(["Killed", 1]));
	publishBaseline(integration, report(["Survived", 1]));
	const scheduling = { cursor: stage, attempts: {} };
	writeFileSync(join(repo, ".git/fixture-10.json"), "not JSON");
	publishCheckpoint(
		repo,
		jobs.slice(0, 1),
		scheduling,
		join(repo, ".git/fixture-20.json"),
	);
	publishCheckpoint(
		repo,
		jobs.slice(1),
		{ cursor: null, attempts: {} },
		join(repo, ".git/fixture-30.json"),
	);
	rmSync(unit.cacheDirectory, { recursive: true });
	rmSync(integration.cacheDirectory, { recursive: true });
	installArtifactFixture(repo);

	const result = await downloadCheckpoint(
		repo,
		jobs,
		performance.now() + 2_000,
		undefined,
	);

	expect(result).toEqual({ importedStages: 2, scheduling });
	expect(statuses(restoreBaseline(unit))).toEqual(["Killed"]);
	expect(statuses(restoreBaseline(integration))).toEqual(["Survived"]);
	expect(readFileSync(join(repo, ".git/downloads.log"), "utf8")).toBe(
		"10\n20\n30\n",
	);
});

test.each(["sync", "cancellable"] as const)(
	"standalone %s download accepts the first matching repository stage",
	async (mode) => {
		const repo = checkout();
		const context = mutationContext(repo, workspace, "unit", defaultConfig);
		publishBaseline(context, report(["Killed", 1]));
		publishCheckpoint(
			repo,
			[{ id: stage, context }],
			{ cursor: null, attempts: {} },
			join(repo, ".git/fixture-20.json"),
		);
		rmSync(context.cacheDirectory, { recursive: true });
		installArtifactFixture(repo);
		const deadline = performance.now() + 2_000;

		const result =
			mode === "sync"
				? downloadBaseline(context, deadline)
				: await downloadBaselineCancellable(context, deadline, undefined);

		expect(result).toBe(true);
		expect(statuses(restoreBaseline(context))).toEqual(["Killed"]);
		expect(readFileSync(join(repo, ".git/downloads.log"), "utf8")).toBe(
			"10\n20\n",
		);
	},
);

test("an aborted transfer leaves local checkpoint state unmodified", async () => {
	const repo = checkout();
	const context = mutationContext(repo, workspace, "unit", defaultConfig);
	installArtifactFixture(repo);

	const result = await downloadCheckpoint(
		repo,
		[{ id: stage, context }],
		performance.now() + 2_000,
		AbortSignal.abort(),
	);

	expect(result).toBe(false);
	expect(restoreBaseline(context)).toBeNull();
	expect(() => readFileSync(join(repo, ".git/downloads.log"))).toThrow();
});
