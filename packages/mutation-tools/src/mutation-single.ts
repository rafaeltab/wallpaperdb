import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
	git,
	isMutationSource,
	isMutationToolInput,
	mutationContext,
	restoreBaseline,
	publishBaseline,
	importBaseline,
} from "./lib/mutation-state.ts";
import { runBounded } from "./lib/mutation-process.ts";
import { downloadBaselineCancellable } from "./lib/mutation-remote.ts";
import { readMutationTimings } from "./lib/mutation-timings.ts";
import type { Baseline, SuiteConfig } from "./lib/mutation-types.ts";

const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
type StandaloneSummary = {
	workspace: string;
	suite: string;
	scope: string;
	budgetSeconds: number;
	outcome: string;
	total: number | null;
	completed: number;
	executed: number;
	errors: number;
	baselineRestored: boolean;
	checkpointSaved: boolean;
	checkpointReuseSeconds: number;
	elapsedSeconds?: number;
};

type RunFiles = {
	output: string;
	run: string;
	runnerTimings: string;
	sandbox?: string;
};

function standaloneBudget(budget: string) {
	const budgetMs = Number(budget) * 1000;
	if (!Number.isFinite(budgetMs) || budgetMs < 1000 || budgetMs > 3_600_000)
		throw new Error("--budget must be 1 to 3600 seconds");
	if (!process.env.GITHUB_ACTIONS && budgetMs > 300_000)
		throw new Error(
			"Local mutation diagnostics require a budget of at most 300 seconds including shutdown",
		);
	return budgetMs;
}

function readStandaloneArgs() {
	const { values } = parseArgs({
		options: {
			package: { type: "string" },
			suite: { type: "string", default: "unit" },
			scope: { type: "string", default: "changed" },
			base: { type: "string", default: "origin/main" },
			budget: {
				type: "string",
				default: process.env.GITHUB_ACTIONS ? "900" : "60",
			},
			baseline: { type: "string" },
			offline: { type: "boolean", default: false },
		},
	});
	if (!values.package || !/^[a-z0-9-]+$/.test(values.package))
		throw new Error("--package requires a workspace basename");
	if (!["all", "changed"].includes(values.scope))
		throw new Error("--scope must be all or changed");
	return {
		...values,
		package: values.package,
		budgetMs: standaloneBudget(values.budget),
	};
}

type StandaloneArgs = ReturnType<typeof readStandaloneArgs>;
type StandaloneRun = ReturnType<typeof prepareStandaloneRun>;

function resolveStandaloneWorkspace(values: StandaloneArgs) {
	const root = git(process.cwd(), "rev-parse", "--show-toplevel");
	const workspace = ["apps", "packages"]
		.map((p) => `${p}/${values.package}`)
		.find((p) => existsSync(join(root, p, "package.json")));
	if (!workspace) throw new Error(`Workspace not found: ${values.package}`);
	const cwd = join(root, workspace);
	const configPath = join(cwd, "mutation.config.json");
	if (!existsSync(configPath))
		throw new Error(
			`Add mutation.config.json to opt ${workspace} into mutation testing`,
		);
	const config = json(configPath).suites[values.suite] as
		| SuiteConfig
		| undefined;
	if (!config) throw new Error(`Unknown mutation suite: ${values.suite}`);
	if (config.fixture)
		throw new Error(
			"Standalone mode cannot run fixture-backed suites; use the repository coordinator",
		);
	return { root, workspace, cwd, config };
}

function findStandaloneSources({
	root,
	workspace,
	cwd,
	config,
}: ReturnType<typeof resolveStandaloneWorkspace>) {
	const files = execFileSync(
		"git",
		[
			"ls-files",
			"-z",
			"--cached",
			"--others",
			"--exclude-standard",
			"--",
			workspace,
		],
		{ cwd: root, encoding: "utf8" },
	)
		.split("\0")
		.filter(Boolean);
	return [
		...new Set(
			files
				.map((f) => f.slice(workspace.length + 1))
				.filter(
					(f) =>
						isMutationSource(f) &&
						existsSync(join(cwd, f)) &&
						(!config.sourceRoots ||
							config.sourceRoots.some((prefix: string) =>
								f.startsWith(prefix),
							)),
				),
		),
	].sort();
}

function selectSourceScope(
	{ root, workspace }: ReturnType<typeof resolveStandaloneWorkspace>,
	context: ReturnType<typeof mutationContext>,
	sourceFiles: string[],
	scope: string,
	baseRef: string,
) {
	if (scope === "all") return { scope, mutate: sourceFiles };
	const base = git(root, "merge-base", baseRef, "HEAD");
	const changed = [
		...new Set(
			[
				...execFileSync("git", ["diff", "--name-only", "-z", base], {
					cwd: root,
					encoding: "utf8",
				}).split("\0"),
				...execFileSync(
					"git",
					["ls-files", "--others", "--exclude-standard", "-z"],
					{ cwd: root, encoding: "utf8" },
				).split("\0"),
			].filter(Boolean),
		),
	];
	// Source-only edits can narrow scope. Test/helper/toolchain/dependency changes
	// select the full workspace and let Stryker decide which results remain valid.
	if (
		changed
			.filter(
				(f) =>
					isMutationToolInput(f) ||
					context.watchRoots.some(
						(dir) => f === dir || f.startsWith(`${dir}/`),
					),
			)
			.some(
				(f) =>
					!f.startsWith(`${workspace}/`) ||
					!sourceFiles.includes(f.slice(workspace.length + 1)),
			)
	)
		return { scope: "all", mutate: sourceFiles };
	return {
		scope: "changed",
		mutate: sourceFiles.filter((f) => changed.includes(`${workspace}/${f}`)),
	};
}

async function restoreExecutionBaseline(
	request: StandaloneArgs,
	context: ReturnType<typeof mutationContext>,
	deadline: number,
	signal: AbortSignal,
	mayNeedRemote: boolean,
	summary: StandaloneSummary,
) {
	const start = performance.now();
	if (request.baseline && !importBaseline(context, resolve(request.baseline)))
		throw new Error("Baseline is incompatible with this workspace/toolchain");
	const baseline = readTimedBaseline(context, start, summary);
	if (baseline || request.offline || !mayNeedRemote) return baseline;
	await downloadBaselineCancellable(context, deadline, signal);
	return readTimedBaseline(context, performance.now(), summary);
}

function readTimedBaseline(
	context: ReturnType<typeof mutationContext>,
	start: number,
	summary: StandaloneSummary,
) {
	const baseline = restoreBaseline(context, { forExecution: true });
	summary.checkpointReuseSeconds += (performance.now() - start) / 1000;
	return baseline;
}

function seedIncrementalFile(
	file: string,
	baseline: Baseline | null,
	summary: StandaloneSummary,
) {
	const start = performance.now();
	if (baseline) writeFileSync(file, JSON.stringify(baseline.report));
	const initial = existsSync(file) ? readFileSync(file, "utf8") : null;
	summary.checkpointReuseSeconds += (performance.now() - start) / 1000;
	return initial;
}

async function runStandaloneWorker(
	{ cwd, config }: ReturnType<typeof resolveStandaloneWorkspace>,
	files: RunFiles,
	{ incrementalFile, progress, complete }: StandaloneWorkerFiles,
	mutate: string[],
	executionDeadline: number,
) {
	files.sandbox = mkdtempSync(join(tmpdir(), "wallpaperdb-mutation-"));
	const options = {
		testRunner: "checkpoint-vitest",
		plugins: [
			import.meta.resolve("@stryker-mutator/vitest-runner"),
			new URL("./lib/mutation-reporter.ts", import.meta.url).href,
		],
		vitest: config.vitest,
		mutate,
		coverageAnalysis: "perTest",
		concurrency: 1,
		incremental: true,
		incrementalFile,
		tempDirName: files.sandbox,
		ignorePatterns: ["/reports", "/coverage", "/dist"],
		reporters: ["progress-append-only", "html", "json", "checkpoint-progress"],
		htmlReporter: { fileName: join(files.run, "mutation.html") },
		jsonReporter: { fileName: join(files.run, "mutation.json") },
		thresholds: { high: 80, low: 60, break: null },
		timeoutMS: config.timeoutMS ?? 5000,
		timeoutFactor: 1.5,
	};
	const configFile = join(files.run, "stryker.json");
	writeFileSync(configFile, JSON.stringify(options));
	const remaining = executionDeadline - performance.now();
	const graceMs = Math.min(15_000, Math.max(0, Math.floor(remaining / 4)));
	return remaining - graceMs < 500
		? { outcome: "budget-exhausted" }
		: await runBounded(
				process.execPath,
				[
					fileURLToPath(new URL("./mutation-worker.ts", import.meta.url)),
					configFile,
					complete,
				],
				{
					cwd,
					budgetMs: remaining - graceMs,
					graceMs,
					env: {
						...process.env,
						WALLPAPERDB_MUTATION_PROGRESS: progress,
						WALLPAPERDB_MUTATION_TIMINGS: files.runnerTimings,
					},
				},
			);
}

type StandaloneWorkerFiles = ReturnType<typeof standaloneWorkerFiles>;

function standaloneWorkerFiles(run: string) {
	return {
		incrementalFile: join(run, "incremental.json"),
		progress: join(run, "progress.json"),
		complete: join(run, "complete"),
	};
}

function elapsedSeconds(invocationStart: number) {
	return Math.round((performance.now() - invocationStart) / 100) / 10;
}

function applyWorkerProgress(
	{ progress, complete }: StandaloneWorkerFiles,
	summary: StandaloneSummary,
	outcome: string,
	invocationStart: number,
) {
	summary.elapsedSeconds = elapsedSeconds(invocationStart);
	Object.assign(
		summary,
		existsSync(progress) ? json(progress) : { total: null },
	);
	summary.outcome = outcome;
	if (summary.errors || (outcome === "completed" && !existsSync(complete)))
		summary.outcome = "failed";
}

function publishStandaloneBaseline(
	run: StandaloneRun,
	reports: StandaloneWorkerFiles,
	initialReport: string | null,
	summary: StandaloneSummary,
) {
	const { target, sourceFiles, context, files } = run;
	const after = mutationContext(target.root, target.workspace, summary.suite, {
		...target.config,
		sourceFiles,
	});
	if (!sameBaselineInputs(context, after)) {
		summary.outcome = "failed";
		console.error(
			"Inputs changed during the run; checkpoint will not be published.",
		);
	}
	const updated = hasIncrementalUpdate(reports, initialReport);
	if (updated && summary.outcome !== "failed") {
		const checkpoint = publishBaseline(context, json(reports.incrementalFile), {
			complete: summary.scope === "all" && summary.outcome === "completed",
		});
		copyFileSync(checkpoint, join(files.run, "checkpoint.json"));
		summary.checkpointSaved = true;
	}
}

function sameBaselineInputs(
	before: ReturnType<typeof mutationContext>,
	after: ReturnType<typeof mutationContext>,
) {
	return after.key === before.key && after.inputDigest === before.inputDigest;
}

function hasIncrementalUpdate(
	{ incrementalFile, complete }: StandaloneWorkerFiles,
	initial: string | null,
) {
	return (
		existsSync(incrementalFile) &&
		(existsSync(complete) || readFileSync(incrementalFile, "utf8") !== initial)
	);
}

async function executeStandaloneMutation(
	run: StandaloneRun,
	mutate: string[],
	baseline: Baseline | null,
	invocationStart: number,
	executionDeadline: number,
) {
	const { target, files, summary } = run;
	summary.baselineRestored = Boolean(baseline);
	const reports = standaloneWorkerFiles(files.run);
	const initial = seedIncrementalFile(
		reports.incrementalFile,
		baseline,
		summary,
	);
	const result = await runStandaloneWorker(
		target,
		files,
		reports,
		mutate,
		executionDeadline,
	);
	applyWorkerProgress(reports, summary, result.outcome, invocationStart);
	publishStandaloneBaseline(run, reports, initial, summary);
}

function clearCheckpointCredentials() {
	delete process.env.GH_TOKEN;
	delete process.env.GITHUB_TOKEN;
}

function writeStandaloneSummary(run: string, summary: StandaloneSummary) {
	writeFileSync(join(run, "summary.json"), JSON.stringify(summary, null, 2));
}

function copyStandaloneArtifacts(run: string, output: string) {
	// Stable paths are presentation/artifact outputs only, never cache inputs.
	for (const name of [
		"summary.json",
		"checkpoint.json",
		"mutation.json",
		"mutation.html",
	]) {
		const file = join(run, name),
			destination = join(output, name);
		if (existsSync(file)) copyFileSync(file, destination);
		else rmSync(destination, { force: true });
	}
}

async function observeCancellation(
	signal: AbortSignal,
	summary: StandaloneSummary,
) {
	// Signals queued during synchronous publication need an event-loop turn.
	await new Promise<void>((resolve) => setImmediate(resolve));
	if (!signal.aborted || ["failed", "cancelled"].includes(summary.outcome))
		return false;
	summary.outcome = "cancelled";
	return true;
}

async function finishStandaloneRun(
	files: RunFiles,
	summary: StandaloneSummary,
	invocationStart: number,
	signal: AbortSignal,
) {
	const { run, output, sandbox, runnerTimings } = files;
	if (sandbox) rmSync(sandbox, { recursive: true, force: true });
	Object.assign(summary, readMutationTimings(runnerTimings));
	await observeCancellation(signal, summary);
	summary.elapsedSeconds = elapsedSeconds(invocationStart);
	writeStandaloneSummary(run, summary);
	copyStandaloneArtifacts(run, output);
	if (await observeCancellation(signal, summary)) {
		writeStandaloneSummary(run, summary);
		copyFileSync(join(run, "summary.json"), join(output, "summary.json"));
	}
	console.log(
		`Mutation ${summary.outcome}: ${summary.completed}/${summary.total ?? "?"} results, ${summary.executed} executed; checkpoint ${summary.checkpointSaved ? "saved" : "not saved"}.`,
	);
}

function standaloneExitCode(outcome: string) {
	switch (outcome) {
		case "completed":
		case "no-changes":
			return 0;
		case "budget-exhausted":
			return 2;
		case "cancelled":
			return 130;
		default:
			return 1;
	}
}

function prepareStandaloneRun(request: StandaloneArgs) {
	const target = resolveStandaloneWorkspace(request);
	const { root, workspace, cwd, config } = target;
	const sourceFiles = findStandaloneSources(target);
	const context = mutationContext(root, workspace, request.suite, {
		...config,
		sourceFiles,
	});
	const output = join(cwd, "reports/mutation", request.suite);
	mkdirSync(output, { recursive: true });
	// Each invocation has private input/output files, even in the same worktree.
	const run = mkdtempSync(join(output, "run-"));
	const files: RunFiles = {
		output,
		run,
		runnerTimings: join(run, "runner-timings.jsonl"),
	};
	const selection = selectSourceScope(
		target,
		context,
		sourceFiles,
		request.scope,
		request.base,
	);
	const summary: StandaloneSummary = {
		workspace,
		suite: request.suite,
		scope: selection.scope,
		budgetSeconds: request.budgetMs / 1000,
		outcome: "completed",
		total: 0,
		completed: 0,
		executed: 0,
		errors: 0,
		baselineRestored: false,
		checkpointSaved: false,
		checkpointReuseSeconds: 0,
	};
	return { files, target, context, selection, sourceFiles, summary };
}

async function runStandalone(
	run: StandaloneRun,
	request: StandaloneArgs,
	invocationStart: number,
	deadline: number,
	signal: AbortSignal,
) {
	const { target, context, selection, summary } = run;
	const environmentCanWiden = Boolean(target.config.environmentKeys?.length);
	const baseline = await restoreExecutionBaseline(
		request,
		context,
		deadline,
		signal,
		environmentCanWiden || selection.mutate.length > 0,
		summary,
	);
	// Remote transfer is finished before application tests inherit the environment.
	clearCheckpointCredentials();
	const mutate = selectStandaloneMutations(run, environmentCanWiden, baseline);
	await observeCancellation(signal, summary);
	if (signal.aborted) return;
	if (mutate.length === 0) {
		summary.outcome = "no-changes";
		console.log(
			"No mutation sources selected. This does not establish a full baseline.",
		);
		return;
	}
	await executeStandaloneMutation(
		run,
		mutate,
		baseline,
		invocationStart,
		deadline,
	);
}

function selectStandaloneMutations(
	{ summary, selection, sourceFiles }: StandaloneRun,
	environmentCanWiden: boolean,
	baseline: Baseline | null,
) {
	if (!environmentCanWiden || baseline) return selection.mutate;
	summary.scope = "all";
	return sourceFiles;
}

async function main() {
	const invocationStart = performance.now();
	const request = readStandaloneArgs();
	const { budgetMs } = request;
	const executionDeadline =
		invocationStart + budgetMs - Math.min(15_000, Math.floor(budgetMs / 5));
	const run = prepareStandaloneRun(request);
	const { files, summary } = run;
	const cancellation = new AbortController();
	const cancel = () => cancellation.abort();
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	try {
		await runStandalone(
			run,
			request,
			invocationStart,
			executionDeadline,
			cancellation.signal,
		);
	} catch (error) {
		summary.outcome = "failed";
		throw error;
	} finally {
		clearCheckpointCredentials();
		try {
			await finishStandaloneRun(
				files,
				summary,
				invocationStart,
				cancellation.signal,
			);
		} finally {
			process.removeListener("SIGINT", cancel);
			process.removeListener("SIGTERM", cancel);
		}
	}
	return standaloneExitCode(summary.outcome);
}
try {
	process.exitCode = await main();
} catch (caught) {
	const error = caught as NodeJS.ErrnoException & { status?: number };
	console.error(error.message);
	process.exitCode = 1;
}
