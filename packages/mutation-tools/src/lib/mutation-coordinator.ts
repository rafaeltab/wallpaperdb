import { mkdirSync, mkdtempSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { catalog } from "./mutation-catalog.ts";
import {
	git,
	restoreBaseline,
	type mutationContext,
} from "./mutation-state.ts";
import {
	atomicJson,
	atomicCopy,
	importCheckpoint,
	orderWorkspaceStages,
	publishCheckpoint,
	restoreScheduling,
	type CheckpointScheduling,
} from "./mutation-checkpoint.ts";
import { runStage, type StageEvidence } from "./mutation-stage.ts";
import {
	combineStages,
	hash,
	resultCounts,
	resultIndex,
	isProcessed,
} from "./mutation-results.ts";
import { downloadCheckpoint } from "./mutation-remote.ts";
import { acquireMutationLock } from "./mutation-lock.ts";
import { runBounded } from "./mutation-process.ts";
import { parseSurvivorLimit } from "./mutation-survivors.ts";
import type { Baseline, Mutant } from "./mutation-types.ts";

type WorkspacePreparation = Awaited<ReturnType<typeof runBounded>> & {
	elapsedSeconds: number;
	error?: string;
};

async function prepareWorkspace(
	root: string,
	workspace: string,
	availableMs: number,
): Promise<WorkspacePreparation> {
	const start = performance.now();
	const graceMs = Math.min(15_000, Math.max(0, Math.floor(availableMs / 4)));
	const packageName = workspace.split("/").at(-1);
	// The mutation sandbox instruments workspace source. Only dependencies need compiled output.
	const filter = `--filter=@wallpaperdb/${packageName}^...`;
	try {
		const result =
			availableMs - graceMs >= 500
				? await runBounded(
						"make",
						[
							"build",
							`PACKAGE=${packageName}`,
							`TURBO_FLAGS=${filter} --concurrency=1`,
						],
						{
							cwd: root,
							budgetMs: availableMs - graceMs,
							graceMs,
						},
					)
				: { outcome: "budget-exhausted", code: null, signal: null };
		return { ...result, elapsedSeconds: (performance.now() - start) / 1000 };
	} catch (error) {
		return {
			outcome: "failed",
			code: null,
			signal: null,
			error: error instanceof Error ? error.message : String(error),
			elapsedSeconds: (performance.now() - start) / 1000,
		};
	}
}

type MutationJob = ReturnType<typeof catalog>["jobs"][number];
type ReadBaseline = (
	context: ReturnType<typeof mutationContext>,
) => StageEvidence | null;
type StageSummary = Awaited<ReturnType<typeof runStage>>["summary"];

function current(job: MutationJob | undefined, readBaseline: ReadBaseline) {
	if (!job) return null;
	const state = readBaseline(job.context);
	if (state?.inputDigest !== job.context.inputDigest) return null;
	return {
		...state,
		report: {
			...state.report,
			files: Object.fromEntries(
				Object.entries(state.report.files).filter(
					([file]) =>
						(state.provenance?.[file] ?? state.inputDigest) ===
						job.context.inputDigest,
				),
			),
		},
	};
}
function summarize(
	jobs: MutationJob[],
	selected: boolean,
	evidenceJobs: MutationJob[],
	readBaseline: ReadBaseline,
) {
	const workspaces = [];
	for (const workspace of [...new Set(jobs.map((job) => job.workspace))]) {
		const unit = evidenceJobs.find(
			(job: { workspace: unknown; suite: string }) =>
				job.workspace === workspace && job.suite === "unit",
		);
		const integration = jobs.find(
			(job: { workspace: unknown; suite: string }) =>
				job.workspace === workspace && job.suite === "integration",
		);
		const u = current(unit, readBaseline),
			i = current(integration, readBaseline);
		const applicable = (file: string) =>
			Boolean(integration?.sourceFiles.includes(file));
		const targets = [
			...new Set(
				jobs
					.filter((job: { workspace: unknown }) => job.workspace === workspace)
					.flatMap((job) => (selected ? job.mutate : job.sourceFiles)),
			),
		];
		const mutants = combineStages(
			u?.report,
			i?.report,
			applicable,
			Boolean(unit),
		).filter((mutant) => targets.includes(mutant.file));
		// No report is not an empty, complete baseline. Discovery must cover every
		// eligible file, including files with zero generated mutants.
		const discovered = [unit ?? integration]
			.filter((job) => job !== undefined)
			.every((job) => {
				const selectedFiles = current(job, readBaseline)?.discovery?.selected;
				const expected = targets;
				return (
					!expected.length ||
					(selectedFiles &&
						expected.every((file) => selectedFiles.includes(file)))
				);
			});
		const counts = resultCounts(mutants);
		workspaces.push({
			workspace,
			...counts,
			eligibleSourceFiles: targets.length,
			discovered,
			complete: discovered && counts.pending === 0,
			inputs: Object.fromEntries(
				[unit, integration]
					.filter((job) => job !== undefined)
					.map((job) => [
						job.suite,
						{
							key: job.context.key,
							inputDigest: job.context.inputDigest,
							fresh: Boolean(current(job, readBaseline)),
						},
					]),
			),
			staleFiles: Object.fromEntries(
				[unit, integration]
					.filter((job) => job !== undefined)
					.map((job) => {
						const state = readBaseline(job.context);
						return [
							job.suite,
							state
								? Object.keys(state.report.files).filter(
										(file) =>
											(state.provenance?.[file] ?? state.inputDigest) !==
											job.context.inputDigest,
									)
								: [],
						];
					}),
			),
			mutants,
		});
	}
	return workspaces;
}

function readOptions(hosted: boolean) {
	const { values } = parseArgs({
		options: {
			package: { type: "string" },
			suite: { type: "string" },
			scope: { type: "string" },
			base: { type: "string", default: "origin/main" },
			budget: {
				type: "string",
				default: hosted ? "900" : "60",
			},
			quantum: { type: "string", default: "120" },
			baseline: { type: "string" },
			offline: { type: "boolean", default: false },
			inventory: { type: "boolean", default: false },
			files: { type: "string" },
			survivors: { type: "string" },
		},
	});
	const packages = values.package?.split(",");
	const survivorLimit = parseSurvivorLimit(values.survivors, packages);
	const scope = values.scope ?? (survivorLimit ? "all" : "changed");
	validateMode(scope, values.suite, survivorLimit, values);
	validatePackageNames(packages);
	const budgetMs = seconds(values.budget, "budget", 3600);
	const quantumMs = seconds(values.quantum, "quantum", 600);
	validateLocalSelection(hosted, values.inventory, packages, budgetMs);
	return {
		...values,
		packages,
		budgetMs,
		quantumMs,
		survivorLimit,
		scope,
		hosted,
	};
}

type Options = ReturnType<typeof readOptions>;
type Catalog = ReturnType<typeof catalog>;
type Visit = Awaited<ReturnType<typeof runStage>>;
type IndexedMutant = Mutant & { file: string };
type RunSummary = {
	outcome: string;
	scope: string;
	budgetSeconds: number;
	publicationReserveSeconds: number;
	workerLimit: number;
	runtime: MutationJob["context"]["compatibility"]["runtime"] | undefined;
	runtimeDiagnostics:
		| MutationJob["context"]["compatibility"]["diagnostics"]
		| undefined;
	remote: string;
	stages: StageSummary[];
	checkpointSaved: boolean;
	inventory: unknown;
	commit: string;
	inputIdentity: string;
	diagnostic?: string;
	error?: string;
	workspaces?: ReturnType<typeof summarize>;
	selectedWorkspaces?: Array<
		ReturnType<typeof summarize>[number] & {
			preparation?: WorkspacePreparation;
		}
	>;
	survivors?: { limit: number; mutants: ReturnType<typeof combineStages> };
	processed?: number;
	total?: number;
	fullBaselineComplete?: boolean;
	fullEligibleTotal?: number | null;
	selectedScopeComplete?: boolean;
	scheduling?: CheckpointScheduling;
	publicationError?: string;
	publicationSeconds?: number;
	elapsedSeconds?: number;
};

function validateMode(
	scope: string,
	suite: string | undefined,
	limit: number | undefined,
	values: { baseline?: string; inventory: boolean },
) {
	if (limit && (suite || values.baseline || values.inventory))
		throw new Error(
			"--survivors cannot be combined with --suite, --baseline or --inventory",
		);
	if (!["changed", "all"].includes(scope))
		throw new Error("--scope must be changed or all");
	if (suite && !["unit", "integration"].includes(suite))
		throw new Error("Invalid --suite");
}

function seconds(value: string, option: string, max: number) {
	const ms = Number(value) * 1000;
	if (!Number.isFinite(ms) || ms < 1000 || ms > max * 1000)
		throw new Error(`--${option} must be 1..${max} seconds`);
	return ms;
}

function validatePackageNames(packages: string[] | undefined) {
	if (packages?.some((name) => !/^[a-z0-9-]+$/.test(name)))
		throw new Error("Invalid --package selection");
}

function validateLocalSelection(
	hosted: boolean,
	inventory: boolean,
	packages: string[] | undefined,
	budgetMs: number,
) {
	if (!hosted && !inventory && (packages?.length !== 1 || budgetMs > 300_000))
		throw new Error(
			"Local diagnostics require --package and a budget of at most 300 seconds including shutdown. Build baselines in CI.",
		);
}

function selectJobs(full: Catalog, { packages, suite }: Options) {
	for (const name of packages ?? [])
		if (!full.jobs.some((job) => basename(job.workspace) === name))
			throw new Error(
				`No enabled stages for ${name}; see mutation.inventory.json`,
			);
	const jobs = full.jobs
		.filter((job) => !packages || packages.includes(basename(job.workspace)))
		.filter((job) => !suite || job.suite === suite);
	if (!jobs.length)
		throw new Error(
			"No enabled stages selected; consult make test-mutation ARGS=--inventory",
		);
	return jobs;
}

function prepareSelection(jobs: MutationJob[], files: string | undefined) {
	// A declared environment can invalidate a stage independently of the Git diff.
	for (const job of jobs) {
		if (job.config.environmentKeys?.length && !restoreBaseline(job.context)) {
			job.mutate = job.sourceFiles;
			job.scope = "all";
		}
	}
	if (files) selectFiles(jobs, files.split(","));
}

function selectFiles(jobs: MutationJob[], files: string[]) {
	for (const file of files)
		if (!jobs.some((job) => job.sourceFiles.includes(file)))
			throw new Error(`File outside eligible scope: ${file}`);
	for (const job of jobs) {
		job.mutate = job.mutate.filter((file) => files.includes(file));
		job.scope = "representative";
	}
}

function mutationsDiscovered(state: StageEvidence | null, files: string[]) {
	const discovered = state?.discovery?.selected;
	return Boolean(
		discovered && files.every((file) => discovered.includes(file)),
	);
}

function completeUnitEvidence(
	unit: StageEvidence | null,
	integration: MutationJob,
) {
	if (!unit || !mutationsDiscovered(unit, integration.mutate)) return false;
	const selected = new Set(integration.mutate);
	return [...resultIndex(unit.report).values()].every(
		(mutant) => !selected.has(mutant.file) || isProcessed(mutant),
	);
}

function testableByIntegration(status: string) {
	return status === "Survived" || status === "NoCoverage";
}

export function nextStageAttempt(
	job: MutationJob,
	unit: StageEvidence | null,
	before: StageEvidence | null,
	after: StageEvidence | null,
	prior: CheckpointScheduling["attempts"][string] | undefined,
) {
	const unitResults = resultIndex(unit?.report);
	const selectedEvidence = (state: StageEvidence | null) =>
		[...resultIndex(state?.report)]
			.filter(
				([id, mutant]) =>
					job.mutate.includes(mutant.file) &&
					(!unit || testableByIntegration(unitResults.get(id)?.status ?? "")),
			)
			.map(([, mutant]) => mutant);
	const processed = (state: StageEvidence | null) =>
		selectedEvidence(state).filter(isProcessed).length;
	const selectedComplete =
		mutationsDiscovered(after, job.mutate) &&
		selectedEvidence(after).every(isProcessed);
	const noProgress = processed(after) <= processed(before) && !selectedComplete;
	const previousAttempts =
		prior?.inputDigest === job.context.inputDigest ? prior.noProgress : 0;
	return {
		inputDigest: job.context.inputDigest,
		noProgress: noProgress ? previousAttempts + 1 : 0,
	};
}

function clearCheckpointCredentials() {
	delete process.env.GH_TOKEN;
	delete process.env.GITHUB_TOKEN;
}

function classifyRun(
	summary: RunSummary,
	cancelled: boolean,
	hasSelection: boolean,
) {
	if (
		summary.selectedWorkspaces?.some(
			(workspace) => workspace.counts.RuntimeError,
		)
	)
		return "failed";
	if (summary.outcome === "failed") return "failed";
	if (cancelled) return "cancelled";
	if (!hasSelection) return "no-changes";
	return summary.selectedScopeComplete ? summary.outcome : "incomplete";
}

function survivorList(summary: RunSummary, ids: string[], limit: number) {
	const verified = new Map(
		summary.selectedWorkspaces
			?.flatMap((workspace) => workspace.mutants)
			.filter((mutant) => mutant.status === "Survived")
			.map((mutant) => [mutant.id, mutant]),
	);
	return { limit, mutants: ids.flatMap((id) => verified.get(id) ?? []) };
}

function classifySearch(summary: RunSummary, found: number, limit: number) {
	if (["failed", "cancelled"].includes(summary.outcome)) return summary.outcome;
	if (found === limit) return "survivor-limit-reached";
	if (summary.stages.some((stage) => stage.outcome === "budget-exhausted"))
		return "incomplete";
	return summary.outcome;
}

function updateSearchSummary(
	summary: RunSummary,
	ids: string[],
	limit: number,
) {
	summary.survivors = survivorList(summary, ids, limit);
	summary.outcome = classifySearch(
		summary,
		summary.survivors.mutants.length,
		limit,
	);
	if (summary.outcome === "incomplete")
		summary.diagnostic =
			summary.stages.find((stage) => stage.diagnostic)?.diagnostic ??
			"The run ended before the selected mutation scope was complete";
	if (summary.outcome !== "completed") {
		for (const workspace of [
			...(summary.selectedWorkspaces ?? []),
			...(summary.workspaces ?? []),
		])
			workspace.mutationScore = null;
	}
}

function printSummary(summary: RunSummary, workspace: string, output: string) {
	if (summary.survivors) {
		const { limit, mutants } = summary.survivors;
		console.log(
			`Mutation ${summary.outcome}. Found ${mutants.length}/${limit} requested survivors in ${workspace}.`,
		);
		for (const { file, location, mutatorName, replacement } of mutants)
			console.log(
				`  ${workspace}/${file}:${location.start.line}:${location.start.column} ${mutatorName} ${JSON.stringify(replacement)}`,
			);
		if (summary.diagnostic) console.log(summary.diagnostic);
		console.log(`Report ${join(output, "summary.json")}`);
		return;
	}
	console.log(
		`Mutation ${summary.outcome}: ${summary.processed}/${summary.total} discovered mutations processed; full baseline ${summary.fullBaselineComplete ? "complete" : "incomplete"}; checkpoint ${summary.checkpointSaved ? "saved" : "unavailable"}`,
	);
}

class MutationRun {
	private readonly root: string;
	private readonly full: Catalog;
	private readonly jobs: MutationJob[];
	private readonly options: Options;
	private readonly invocationStart: number;
	private readonly output: string;
	private readonly run: string;
	private readonly summary: RunSummary;
	private readonly publicationReserveMs: number;
	private readonly advancesSchedule: boolean;
	private scheduling: CheckpointScheduling = { cursor: null, attempts: {} };
	private readonly baselines = new Map<string, Baseline | null>();
	private readonly diagnosticEvidence = new Map<string, StageEvidence>();
	private readonly preparation = new Map<string, WorkspacePreparation>();
	private readonly survivorIds: string[] = [];
	private readonly cancellation = new AbortController();
	private cancelled = false;
	private start = performance.now();

	constructor(
		root: string,
		full: Catalog,
		jobs: MutationJob[],
		options: Options,
		invocationStart: number,
	) {
		this.root = root;
		this.full = full;
		this.jobs = jobs;
		this.options = options;
		this.invocationStart = invocationStart;
		const { survivorLimit, budgetMs, files, scope } = options;
		this.publicationReserveMs = Math.min(15_000, Math.floor(budgetMs / 5));
		this.advancesSchedule =
			!survivorLimit && jobs.length === full.jobs.length && !files;
		this.output = survivorLimit
			? join(root, jobs[0].workspace, "reports/mutation/survivors")
			: join(root, "reports/mutation");
		mkdirSync(this.output, { recursive: true });
		this.run = mkdtempSync(join(this.output, "run-"));
		this.summary = {
			outcome: "completed",
			scope: files ? "representative" : scope,
			budgetSeconds: budgetMs / 1000,
			publicationReserveSeconds: this.publicationReserveMs / 1000,
			workerLimit: 1,
			runtime: full.jobs[0]?.context.compatibility.runtime,
			runtimeDiagnostics: full.jobs[0]?.context.compatibility.diagnostics,
			remote: "offline",
			stages: [],
			checkpointSaved: false,
			inventory: full.inventory,
			commit: git(root, "rev-parse", "HEAD"),
			inputIdentity: hash(
				JSON.stringify(
					full.jobs.map((job) => [job.id, job.context.inputDigest]),
				),
			),
		};
	}

	private readPublishedBaseline = (
		context: ReturnType<typeof mutationContext>,
	) => {
		if (!this.baselines.has(context.key))
			this.baselines.set(context.key, restoreBaseline(context));
		return this.baselines.get(context.key) ?? null;
	};

	private readBaseline: ReadBaseline = (context) =>
		this.diagnosticEvidence.get(context.key) ??
		this.readPublishedBaseline(context);
	private isCancelled = () => this.cancelled;
	private cancel = () => {
		this.cancelled = true;
		this.cancellation.abort();
	};

	private executionDeadline() {
		return (
			(this.options.hosted ? this.start : this.invocationStart) +
			this.options.budgetMs -
			this.publicationReserveMs
		);
	}

	private loadExplicitCheckpoint(file: string) {
		const imported = importCheckpoint(this.root, this.full.jobs, resolve(file));
		if (!imported.importedStages)
			return "incompatible-explicit-import-cold-fallback";
		this.scheduling = imported.scheduling;
		return "explicit-import";
	}

	private async loadRemoteCheckpoint() {
		const imported = await downloadCheckpoint(
			this.root,
			this.full.jobs,
			this.options.hosted ? Infinity : this.executionDeadline(),
			this.cancellation.signal,
		);
		if (!imported)
			return this.cancelled
				? "cancelled-during-transfer"
				: "unavailable-bounded-cold-fallback";
		if (imported.importedStages && imported.scheduling) {
			this.scheduling = imported.scheduling;
			return this.cancelled
				? "cancelled-during-transfer"
				: "default-branch-checkpoint";
		}
		console.warn(
			"Default-branch artifact has no compatible stages; bounded cold fallback",
		);
		return "incompatible-default-branch-checkpoint-cold-fallback";
	}

	private async prepareRun() {
		const { survivorLimit, baseline, offline, files } = this.options;
		if (!survivorLimit) this.scheduling = restoreScheduling(this.root);
		let remote = "offline";
		if (baseline) remote = this.loadExplicitCheckpoint(baseline);
		else if (!offline && !survivorLimit)
			remote = await this.loadRemoteCheckpoint();
		clearCheckpointCredentials();
		prepareSelection(this.jobs, files);
		this.summary.remote = remote;
		this.start = performance.now();
	}

	private observeOutcome(outcome: string | undefined) {
		if (outcome === "failed") this.summary.outcome = "failed";
		if (outcome === "cancelled") this.cancelled = true;
	}

	private async prepareWorkspace(job: MutationJob, deadline: number) {
		if (!this.preparation.has(job.workspace)) {
			const prepared = await prepareWorkspace(
				this.root,
				job.workspace,
				Math.min(this.options.quantumMs, deadline - performance.now()),
			);
			this.preparation.set(job.workspace, prepared);
			this.observeOutcome(prepared.outcome);
		}
		return this.preparation.get(job.workspace)?.outcome === "completed";
	}

	private unitJobFor(job: MutationJob) {
		if (job.suite !== "integration") return undefined;
		return this.full.jobs.find(
			(other) => other.workspace === job.workspace && other.suite === "unit",
		);
	}

	private searchFor(job: MutationJob, unitMutants: IndexedMutant[]) {
		const { survivorLimit } = this.options;
		if (!survivorLimit) return undefined;
		const integration =
			job.suite === "unit"
				? this.jobs.find(
						(other) =>
							other.workspace === job.workspace &&
							other.suite === "integration",
					)
				: undefined;
		return {
			limit: survivorLimit - this.survivorIds.length,
			deferredFiles: integration?.sourceFiles,
			unitSurvivors: unitMutants
				.filter(
					(mutant) =>
						mutant.status === "Survived" && (mutant.testsCompleted ?? 0) > 0,
				)
				.map((mutant) => mutant.id),
		};
	}

	private launchStage(
		job: MutationJob,
		deadline: number,
		unit: StageEvidence | null,
		unitMutants: IndexedMutant[],
	) {
		const remaining = deadline - performance.now();
		const visitMs = Math.min(this.options.quantumMs, remaining);
		const graceMs = Math.min(15_000, Math.floor(visitMs / 4));
		if (visitMs - graceMs < 500) {
			if (this.advancesSchedule) this.scheduling.cursor = job.id;
			return;
		}
		console.log(
			`Mutation stage ${job.id}; ${(visitMs / 1000).toFixed(2)}s slice including ${(graceMs / 1000).toFixed(2)}s shutdown; ${(remaining / 1000).toFixed(1)}s aggregate budget remaining`,
		);
		return runStage({
			...job,
			root: this.root,
			unit: unit?.report,
			shouldCancel: this.isCancelled,
			signal: this.cancellation.signal,
			budgetMs: visitMs - graceMs,
			graceMs,
			output: this.options.survivorLimit
				? join(this.output, job.suite)
				: join(this.root, job.workspace, "reports/mutation", job.suite),
			survivors: this.searchFor(job, unitMutants),
		});
	}

	private async stageWithLease(
		job: MutationJob,
		deadline: number,
		unit: StageEvidence | null,
		unitMutants: IndexedMutant[],
	) {
		let releaseLock: (() => void) | undefined;
		try {
			if (job.suite === "integration" && !this.options.hosted)
				releaseLock = await acquireMutationLock(
					Math.max(1, Math.min(15_000, deadline - performance.now())),
					this.cancellation.signal,
				);
			if (this.cancelled) return;
			return await this.launchStage(job, deadline, unit, unitMutants);
		} catch (error) {
			if (this.cancelled && (error as Error).name === "AbortError") return;
			throw error;
		} finally {
			releaseLock?.();
		}
	}

	private recordStage(
		job: MutationJob,
		result: Visit,
		unit: StageEvidence | null,
		before: StageEvidence | null,
	) {
		this.summary.stages.push(result.summary);
		if (this.options.survivorLimit) {
			if (result.evidence) {
				this.diagnosticEvidence.set(job.context.key, result.evidence);
				this.survivorIds.push(...(result.summary.survivorIds ?? []));
			}
		} else {
			this.baselines.delete(job.context.key);
			this.recordAttempt(job, unit, before);
		}
		this.observeOutcome(result.summary.outcome);
	}

	private recordAttempt(
		job: MutationJob,
		unit: StageEvidence | null,
		before: StageEvidence | null,
	) {
		const attempts = this.scheduling.attempts;
		const attempt = nextStageAttempt(
			job,
			unit,
			before,
			current(job, this.readBaseline),
			attempts[job.id],
		);
		attempts[job.id] = attempt;
		if (attempt.noProgress >= 2)
			console.warn(
				`Repeated lack of progress: ${job.id}; increase its CI quantum or diagnose startup/reset costs`,
			);
	}

	private async visit(job: MutationJob, deadline: number) {
		if (!job.mutate.length) return true;
		if (!(await this.prepareWorkspace(job, deadline))) return !this.cancelled;
		const unitJob = this.unitJobFor(job);
		const unit = current(unitJob, this.readBaseline);
		const unitMutants = [...resultIndex(unit?.report).values()];
		if (
			unitJob &&
			!unitMutants.some(
				(mutant) =>
					job.mutate.includes(mutant.file) &&
					testableByIntegration(mutant.status),
			)
		)
			return true;
		const before = current(job, this.readBaseline);
		const result = await this.stageWithLease(job, deadline, unit, unitMutants);
		if (!result) return false;
		this.recordStage(job, result, unit, before);
		return true;
	}

	private canVisit(deadline: number) {
		return (
			!this.cancelled &&
			performance.now() < deadline &&
			this.survivorIds.length !== this.options.survivorLimit
		);
	}

	private async visitStages() {
		const deadline = this.executionDeadline();
		const ordered = orderWorkspaceStages(
			this.jobs,
			this.scheduling.cursor,
			(unit, integration) =>
				completeUnitEvidence(current(unit, this.readBaseline), integration),
		);
		for (const [index, job] of ordered.entries()) {
			if (!this.canVisit(deadline)) break;
			if (this.advancesSchedule)
				this.scheduling.cursor = ordered[(index + 1) % ordered.length].id;
			if (!(await this.visit(job, deadline))) break;
		}
	}

	private publishCheckpoint() {
		this.summary.scheduling = this.scheduling;
		const checkpoint = join(this.run, "checkpoint.json");
		try {
			publishCheckpoint(
				this.root,
				this.full.jobs,
				this.scheduling,
				checkpoint,
				this.readPublishedBaseline,
			);
			atomicCopy(checkpoint, join(this.output, "checkpoint.json"));
			this.summary.checkpointSaved = true;
		} catch (error) {
			this.summary.outcome = "failed";
			this.summary.publicationError = (error as Error).message;
		}
	}

	private summarizeRun() {
		const { summary, full, jobs, readBaseline } = this;
		const { survivorLimit } = this.options;
		summary.workspaces = summarize(full.jobs, false, full.jobs, readBaseline);
		const selected = summarize(jobs, true, full.jobs, readBaseline).map(
			(workspace) => {
				const preparation = this.preparation.get(workspace.workspace);
				return {
					...workspace,
					preparation,
					complete:
						workspace.complete &&
						(!workspace.eligibleSourceFiles ||
							preparation?.outcome === "completed"),
				};
			},
		);
		summary.selectedWorkspaces = selected;
		summary.processed = selected.reduce(
			(n, workspace) => n + workspace.processed,
			0,
		);
		summary.total = selected.reduce((n, workspace) => n + workspace.total, 0);
		summary.fullBaselineComplete =
			!survivorLimit &&
			summary.workspaces.every((workspace) => workspace.complete);
		summary.fullEligibleTotal =
			!survivorLimit &&
			summary.workspaces.every((workspace) => workspace.discovered)
				? summary.workspaces.reduce((n, workspace) => n + workspace.total, 0)
				: null;
		summary.selectedScopeComplete = selected.every(
			(workspace) => workspace.complete,
		);
		summary.outcome = classifyRun(
			summary,
			this.cancelled,
			jobs.some((job) => job.mutate.length),
		);
	}

	private saveSummary() {
		const snapshot = join(this.run, "summary.json");
		atomicJson(snapshot, this.summary);
		atomicCopy(snapshot, join(this.output, "summary.json"));
	}

	private async publish() {
		const { summary } = this;
		const { survivorLimit, hosted } = this.options;
		const publicationStart = performance.now();
		this.summarizeRun();
		if (survivorLimit)
			updateSearchSummary(summary, this.survivorIds, survivorLimit);
		else this.publishCheckpoint();
		// Let signals queued during synchronous publication update the outcome.
		await new Promise((resolve) => setImmediate(resolve));
		if (this.cancelled && summary.outcome !== "failed")
			summary.outcome = "cancelled";
		summary.publicationSeconds = (performance.now() - publicationStart) / 1000;
		summary.elapsedSeconds =
			(performance.now() - (hosted ? this.start : this.invocationStart)) / 1000;
		this.saveSummary();
		await new Promise((resolve) => setImmediate(resolve));
		if (this.cancelled && !["failed", "cancelled"].includes(summary.outcome)) {
			summary.outcome = "cancelled";
			this.saveSummary();
		}
		printSummary(summary, this.jobs[0].workspace, this.output);
	}

	async execute() {
		process.on("SIGINT", this.cancel);
		process.on("SIGTERM", this.cancel);
		try {
			await this.prepareRun();
			await this.visitStages();
		} catch (error) {
			this.summary.outcome = "failed";
			this.summary.error = (error as Error).stack;
			console.error(this.summary.error);
		} finally {
			clearCheckpointCredentials();
			try {
				await this.publish();
			} finally {
				process.removeListener("SIGINT", this.cancel);
				process.removeListener("SIGTERM", this.cancel);
			}
		}
		if (this.summary.outcome === "failed") return 1;
		if (this.cancelled) return 130;
		return this.summary.outcome === "incomplete" ? 2 : 0;
	}
}

export async function coordinate() {
	const invocationStart = performance.now();
	const options = readOptions(Boolean(process.env.GITHUB_ACTIONS));
	const root = git(process.cwd(), "rev-parse", "--show-toplevel");
	const full = catalog(root, {
		package: options.survivorLimit ? options.packages?.[0] : undefined,
		scope: options.inventory ? "all" : options.scope,
		base: options.base,
	});
	if (options.inventory) {
		console.log(JSON.stringify(full.inventory, null, 2));
		return 0;
	}
	const jobs = selectJobs(full, options);
	return new MutationRun(root, full, jobs, options, invocationStart).execute();
}
