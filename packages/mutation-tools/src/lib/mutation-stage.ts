import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runBounded } from "./mutation-process.ts";
import { FixtureCleanupError, redisFixture } from "./mutation-fixture.ts";
import { readMutationTimings } from "./mutation-timings.ts";
import {
	mutationContext,
	restoreBaseline,
	publishBaseline,
	validateReport,
} from "./mutation-state.ts";
import type { SurvivorSearch } from "./mutation-survivors.ts";
import type {
	Baseline,
	MutationReport,
	SuiteConfig,
} from "./mutation-types.ts";
import {
	isProcessed,
	mergeReports,
	resultIndex,
	resultCounts,
} from "./mutation-results.ts";

const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

type Fixture = Awaited<ReturnType<typeof redisFixture>>;
type StageContext = ReturnType<typeof mutationContext>;

interface StageRequest {
	root: string;
	workspace: string;
	suite: string;
	config: SuiteConfig;
	sourceFiles: string[];
	mutate: string[];
	budgetMs: number;
	graceMs: number;
	unit?: MutationReport;
	output: string;
	survivors?: SurvivorSearch;
	shouldCancel?: () => boolean;
	signal?: AbortSignal;
}

interface StageSummary {
	workspace: string;
	suite: string;
	total: number | null;
	completed: number;
	executed: number;
	errors: number;
	baselineRestored: boolean;
	checkpointSaved: boolean;
	checkpointReuseSeconds: number;
	run: string;
	outcome?: string;
	elapsedSeconds?: number;
	fixtureError?: string;
	results?: ReturnType<typeof resultCounts>;
	diagnostic?: string;
	survivorIds?: string[];
	cleanupError?: string;
	error?: string;
	fixture?: Pick<Fixture, "name" | "image" | "containerIds"> &
		Fixture["timings"];
}

export type StageEvidence = Pick<
	Baseline,
	"inputDigest" | "report" | "discovery" | "provenance"
>;

function stagePaths(output: string) {
	mkdirSync(output, { recursive: true });
	const run = mkdtempSync(join(output, "run-"));
	return {
		run,
		incremental: join(run, "incremental.json"),
		complete: join(run, "complete"),
		progress: join(run, "progress.json"),
		plan: join(run, "plan.json"),
		gate: join(run, "gate.json"),
		survivorStop: join(run, "survivor-stop"),
		survivorSearch: join(run, "survivor-search.json"),
		fixtureFailure: join(run, "fixture-failure.json"),
		timings: join(run, "runner-timings.jsonl"),
		config: join(run, "stryker.json"),
	};
}

type StagePaths = ReturnType<typeof stagePaths>;

function seedIncremental(context: StageContext, files: StagePaths) {
	const baseline = restoreBaseline(context, { forExecution: true });
	if (!baseline) return null;
	const contents = JSON.stringify(baseline.report);
	writeFileSync(files.incremental, contents);
	return contents;
}

function configureWorker(
	request: StageRequest,
	files: StagePaths,
	sandbox: string,
) {
	const { root, workspace, config, mutate, unit, survivors } = request;
	if (unit) {
		const gate = [...resultIndex(unit)]
			.filter(([, mutant]) =>
				["Survived", "NoCoverage"].includes(mutant.status),
			)
			.map(([id]) => id);
		writeFileSync(files.gate, JSON.stringify(gate));
	}
	if (survivors) writeFileSync(files.survivorSearch, JSON.stringify(survivors));
	for (const file of config.externalInputs ?? []) {
		const destination = join(sandbox, file);
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(join(root, file), destination);
	}
	writeFileSync(
		files.config,
		JSON.stringify({
			testRunner: "checkpoint-vitest",
			plugins: [
				import.meta.resolve("@stryker-mutator/vitest-runner"),
				new URL("./mutation-reporter.ts", import.meta.url).href,
			],
			vitest: config.vitest,
			mutate,
			coverageAnalysis: "perTest",
			concurrency: 1,
			incremental: true,
			incrementalFile: files.incremental,
			ignorePatterns: ["/reports", "/coverage", "/dist"],
			reporters: [
				"checkpoint-progress",
				"progress-append-only",
				"html",
				"json",
			],
			htmlReporter: { fileName: join(files.run, "mutation.html") },
			jsonReporter: { fileName: join(files.run, "mutation.json") },
			thresholds: { high: 80, low: 60, break: null },
			timeoutMS: config.timeoutMS ?? 5000,
			timeoutFactor: 1.5,
			// Mirror the workspace's parent so external fixtures retain their relative paths.
			tempDirName: join(sandbox, dirname(workspace)),
		}),
	);
}

function startWorker(
	request: StageRequest,
	files: StagePaths,
	cwd: string,
	remaining: number,
	fixture?: Fixture,
) {
	const { graceMs, unit, survivors } = request;
	return runBounded(
		process.execPath,
		[
			fileURLToPath(new URL("../mutation-worker.ts", import.meta.url)),
			files.config,
			files.complete,
		],
		{
			cwd,
			budgetMs: remaining,
			graceMs: fixture ? Math.max(100, graceMs / 2) : graceMs,
			failureSignal: fixture?.failureSignal,
			env: {
				...process.env,
				...fixture?.env,
				GH_TOKEN: "",
				GITHUB_TOKEN: "",
				TURBO_TOKEN: "",
				TURBO_TEAM: "",
				WALLPAPERDB_MUTATION_PROGRESS: files.progress,
				WALLPAPERDB_MUTATION_TIMINGS: files.timings,
				WALLPAPERDB_MUTATION_PLAN: files.plan,
				WALLPAPERDB_MUTATION_GATE: unit ? files.gate : "",
				WALLPAPERDB_MUTATION_SURVIVORS: survivors ? files.survivorSearch : "",
				WALLPAPERDB_MUTATION_SURVIVOR_STOP: survivors ? files.survivorStop : "",
				WALLPAPERDB_MUTATION_FAILURE_FILE: files.fixtureFailure,
				WALLPAPERDB_MUTATION_EXECUTION_DEADLINE: String(Date.now() + remaining),
			},
		},
	);
}

function workerOutcome(
	result: Awaited<ReturnType<typeof runBounded>>,
	files: StagePaths,
	errors: number,
) {
	if (errors || (result.outcome === "completed" && !existsSync(files.complete)))
		return "failed";
	if (
		result.outcome === "failed" &&
		result.code === 130 &&
		existsSync(files.survivorStop)
	)
		return "survivor-limit-reached";
	return result.outcome;
}

function recordFixtureFailure(
	summary: StageSummary,
	files: StagePaths,
	fixture?: Fixture,
) {
	const resetFailed = existsSync(files.fixtureFailure);
	if (!fixture?.failure && !resetFailed) return false;
	summary.outcome = "failed";
	summary.fixtureError =
		fixture?.failure?.message ??
		"Owned fixture reset failed in the test worker; stage results are not reusable";
	return true;
}

function readStageReport(files: StagePaths, initial: string | null) {
	const planned: MutationReport = json(files.plan);
	const updated =
		existsSync(files.incremental) &&
		(existsSync(files.complete) ||
			readFileSync(files.incremental, "utf8") !== initial);
	const report = mergeReports(
		updated ? [planned, json(files.incremental)] : [planned],
	);
	// The unit gate defers mutants. An ignored plan supplies no result evidence.
	for (const file of Object.values(report.files))
		for (const mutant of file.mutants)
			if (mutant.status === "Ignored") mutant.status = "Pending";
	return report;
}

function withBaseline(
	report: MutationReport,
	baseline: Baseline,
	selected: string[],
	inputDigest: string,
) {
	// Unselected files retain the input identity under which their tests ran.
	const files = Object.fromEntries(
		Object.entries(baseline.report.files).filter(
			([file]) =>
				!selected.includes(file) ||
				(baseline.provenance?.[file] ?? baseline.inputDigest) === inputDigest,
		),
	);
	return mergeReports([{ ...baseline.report, files }, report]);
}

function stageEvidence(
	request: StageRequest,
	context: StageContext,
	files: StagePaths,
	initial: string | null,
	baseline: Baseline | null,
	total: number | null,
): StageEvidence {
	const observed = readStageReport(files, initial);
	const { mutate, sourceFiles } = request;
	const { inputDigest } = context;
	const report = baseline
		? withBaseline(observed, baseline, mutate, inputDigest)
		: observed;
	const provenance = Object.fromEntries(
		Object.keys(report.files).map((file) => [
			file,
			mutate.includes(file)
				? inputDigest
				: (baseline?.provenance?.[file] ?? baseline?.inputDigest),
		]),
	);
	return {
		inputDigest,
		report,
		provenance,
		discovery: { files: sourceFiles, selected: mutate, total },
	};
}

function saveStageEvidence(
	request: StageRequest,
	context: StageContext,
	summary: StageSummary,
	evidence: StageEvidence,
) {
	const { report, discovery, provenance } = evidence;
	summary.results = resultCounts([...resultIndex(report).values()]);
	if (summary.results.counts.RuntimeError) summary.outcome = "failed";
	if (request.survivors) {
		summary.results.mutationScore = null;
		validateReport(report);
		writeFileSync(join(summary.run, "mutation.json"), JSON.stringify(report));
		return evidence;
	}
	const checkpoint = publishBaseline(context, report, {
		discovery,
		provenance,
		complete:
			request.mutate.length === request.sourceFiles.length &&
			summary.outcome === "completed" &&
			Object.values(report.files).every((file) =>
				file.mutants.every(isProcessed),
			),
	});
	copyFileSync(checkpoint, join(summary.run, "checkpoint.json"));
	summary.checkpointSaved = true;
}

function recordStageError(
	summary: StageSummary,
	error: Error,
	cancelled: boolean,
	startupExceeded: boolean,
) {
	if (error instanceof FixtureCleanupError)
		summary.cleanupError = error.message;
	else if (cancelled || startupExceeded) {
		summary.outcome = cancelled ? "cancelled" : "budget-exhausted";
		summary.diagnostic = `Fixture/startup ended without mutation progress: ${error.message}`;
		return;
	}
	summary.outcome = "failed";
	summary.error = error.message;
}

async function closeFixture(summary: StageSummary, fixture: Fixture) {
	try {
		await fixture.close();
	} catch (error) {
		summary.outcome = "failed";
		summary.cleanupError = (error as Error).message;
	}
	const { name, image, containerIds, timings } = fixture;
	summary.fixture = { name, image, containerIds, ...timings };
}

function saveStageSummary(
	summary: StageSummary,
	files: StagePaths,
	output: string,
) {
	Object.assign(summary, readMutationTimings(files.timings));
	writeFileSync(
		join(files.run, "summary.json"),
		JSON.stringify(summary, null, 2),
	);
	for (const name of [
		"summary.json",
		"checkpoint.json",
		"mutation.json",
		"mutation.html",
	]) {
		const destination = join(output, name);
		const source = join(files.run, name);
		if (existsSync(source)) copyFileSync(source, destination);
		else rmSync(destination, { force: true });
	}
}

function verifiedContext(request: StageRequest, original: StageContext) {
	const { root, workspace, suite, config, sourceFiles } = request;
	const after = mutationContext(root, workspace, suite, {
		...config,
		sourceFiles,
	});
	if (after.key !== original.key || after.inputDigest !== original.inputDigest)
		throw new Error(
			"Inputs changed during mutation execution; refusing checkpoint publication",
		);
}

function finishWorker(
	request: StageRequest,
	files: StagePaths,
	context: StageContext,
	baseline: Baseline | null,
	initial: string | null,
	summary: StageSummary,
	fixture?: Fixture,
) {
	const fixtureFailed = recordFixtureFailure(summary, files, fixture);
	verifiedContext(request, context);
	if (fixtureFailed || !existsSync(files.plan)) return { summary, context };
	const observed = stageEvidence(
		request,
		context,
		files,
		initial,
		baseline,
		summary.total,
	);
	const evidence = saveStageEvidence(request, context, summary, observed);
	return { summary, report: observed.report, context, evidence };
}

function diagnoseUnstartedWorker(summary: StageSummary) {
	if (!summary.executed && summary.outcome === "budget-exhausted")
		summary.diagnostic =
			"Startup/coverage collection exhausted this slice without executing mutations";
}

/** One native Stryker/Vitest stage, with a private sandbox and report files. */
export async function runStage(request: StageRequest) {
	const {
		root,
		workspace,
		suite,
		config,
		sourceFiles,
		budgetMs,
		graceMs,
		output,
		shouldCancel = () => false,
		signal,
	} = request;
	const start = performance.now();
	const cwd = join(root, workspace);
	const contextConfig = { ...config, sourceFiles };
	const context = mutationContext(root, workspace, suite, contextConfig);
	const reuseStart = performance.now();
	const baseline = restoreBaseline(context);
	const files = stagePaths(output);
	const initial = seedIncremental(context, files);
	const summary: StageSummary = {
		workspace,
		suite,
		total: null,
		completed: 0,
		executed: 0,
		errors: 0,
		baselineRestored: Boolean(baseline),
		checkpointSaved: false,
		checkpointReuseSeconds: (performance.now() - reuseStart) / 1000,
		run: files.run,
	};
	let sandbox: string | undefined;
	let fixture: Fixture | undefined;
	let workerStarted = false;
	try {
		sandbox = mkdtempSync(join(tmpdir(), "wallpaperdb-mutation-"));
		configureWorker(request, files, sandbox);
		if (config.fixture === "redis-owned-reuse")
			fixture = await redisFixture(
				cwd,
				config.fixtureImage,
				start + budgetMs,
				Math.max(100, graceMs / 2),
				signal,
			);
		const remaining = budgetMs - (performance.now() - start);
		if (shouldCancel()) {
			summary.outcome = "cancelled";
			return { summary, context };
		}
		if (remaining <= 0)
			throw new Error(
				"Fixture setup consumed the stage budget without mutation progress",
			);
		workerStarted = true;
		const result = await startWorker(request, files, cwd, remaining, fixture);
		if (existsSync(files.progress))
			Object.assign(summary, json(files.progress));
		summary.elapsedSeconds = (performance.now() - start) / 1000;
		summary.outcome = workerOutcome(result, files, summary.errors);
		const finished = finishWorker(
			request,
			files,
			context,
			baseline,
			initial,
			summary,
			fixture,
		);
		diagnoseUnstartedWorker(summary);
		return finished;
	} catch (error) {
		recordStageError(
			summary,
			error as Error,
			shouldCancel(),
			!workerStarted && performance.now() >= start + budgetMs,
		);
		return { summary, context };
	} finally {
		if (fixture) await closeFixture(summary, fixture);
		if (sandbox) rmSync(sandbox, { recursive: true, force: true });
		saveStageSummary(summary, files, output);
	}
}
