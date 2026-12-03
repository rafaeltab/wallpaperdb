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
import { runStage } from "./mutation-stage.ts";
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
import type { Baseline } from "./mutation-types.ts";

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
type StageEvidence = Pick<
	Baseline,
	"inputDigest" | "report" | "discovery" | "provenance"
>;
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

export async function coordinate() {
	const invocationStart = performance.now();
	const { values } = parseArgs({
		options: {
			package: { type: "string" },
			suite: { type: "string" },
			scope: { type: "string" },
			base: { type: "string", default: "origin/main" },
			budget: {
				type: "string",
				default: process.env.GITHUB_ACTIONS ? "900" : "60",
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
	if (survivorLimit && (values.suite || values.baseline || values.inventory))
		throw new Error(
			"--survivors cannot be combined with --suite, --baseline or --inventory",
		);
	if (!["changed", "all"].includes(scope))
		throw new Error("--scope must be changed or all");
	if (values.suite && !["unit", "integration"].includes(values.suite))
		throw new Error("Invalid --suite");
	const budgetMs = Number(values.budget) * 1000,
		quantumMs = Number(values.quantum) * 1000;
	if (packages?.some((name) => !/^[a-z0-9-]+$/.test(name)))
		throw new Error("Invalid --package selection");
	if (!Number.isFinite(budgetMs) || budgetMs < 1000 || budgetMs > 3_600_000)
		throw new Error("--budget must be 1..3600 seconds");
	if (!Number.isFinite(quantumMs) || quantumMs < 1000 || quantumMs > 600_000)
		throw new Error("--quantum must be 1..600 seconds");
	const publicationReserveMs = Math.min(15_000, Math.floor(budgetMs / 5));
	if (
		!process.env.GITHUB_ACTIONS &&
		!values.inventory &&
		(packages?.length !== 1 || budgetMs > 300_000)
	)
		throw new Error(
			"Local diagnostics require --package and a budget of at most 300 seconds including shutdown. Build baselines in CI.",
		);
	const root = git(process.cwd(), "rev-parse", "--show-toplevel");
	const full = catalog(root, {
		package: survivorLimit ? packages?.[0] : undefined,
		scope: values.inventory ? "all" : scope,
		base: values.base,
	});
	if (values.inventory) {
		console.log(JSON.stringify(full.inventory, null, 2));
		return 0;
	}
	for (const name of packages ?? [])
		if (!full.jobs.some((job) => job.workspace.split("/").at(-1) === name))
			throw new Error(
				`No enabled stages for ${name}; see mutation.inventory.json`,
			);
	const jobs = full.jobs
		.filter((job) => !packages || packages.includes(basename(job.workspace)))
		.filter((job) => !values.suite || job.suite === values.suite);
	if (!jobs.length)
		throw new Error(
			"No enabled stages selected; consult make test-mutation ARGS=--inventory",
		);

	const output = survivorLimit
		? join(root, jobs[0].workspace, "reports/mutation/survivors")
		: join(root, "reports/mutation");
	mkdirSync(output, { recursive: true });
	const run = mkdtempSync(join(output, "run-"));
	let scheduling: CheckpointScheduling = {
		cursor: null,
		attempts: {},
	};
	let remote = "offline";

	const summary: {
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
	} = {
		outcome: "completed",
		scope: values.files ? "representative" : scope,
		budgetSeconds: budgetMs / 1000,
		publicationReserveSeconds: publicationReserveMs / 1000,
		workerLimit: 1,
		runtime: full.jobs[0]?.context.compatibility.runtime,
		runtimeDiagnostics: full.jobs[0]?.context.compatibility.diagnostics,
		remote,
		stages: [],
		checkpointSaved: false,
		inventory: full.inventory,
		commit: git(root, "rev-parse", "HEAD"),
		inputIdentity: hash(
			JSON.stringify(full.jobs.map((job) => [job.id, job.context.inputDigest])),
		),
	};
	let start = performance.now();
	const baselines = new Map<string, Baseline | null>();
	const diagnosticEvidence = new Map<string, StageEvidence>();
	const readPublishedBaseline = (
		context: ReturnType<typeof mutationContext>,
	) => {
		if (!baselines.has(context.key))
			baselines.set(context.key, restoreBaseline(context));
		return baselines.get(context.key) ?? null;
	};
	const readBaseline: ReadBaseline = (context) =>
		diagnosticEvidence.get(context.key) ?? readPublishedBaseline(context);
	let cancelled = false;
	const cancellation = new AbortController();
	const cancel = () => {
		cancelled = true;
		cancellation.abort();
	};
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	const preparation = new Map<string, WorkspacePreparation>();
	const survivorIds: string[] = [];
	const advancesSchedule =
		!survivorLimit && jobs.length === full.jobs.length && !values.files;
	try {
		if (!survivorLimit) scheduling = restoreScheduling(root);

		if (values.baseline) {
			const imported = importCheckpoint(
				root,
				full.jobs,
				resolve(values.baseline),
			);
			if (imported.importedStages) scheduling = imported.scheduling;
			remote = imported.importedStages
				? "explicit-import"
				: "incompatible-explicit-import-cold-fallback";
		} else if (!values.offline && !survivorLimit) {
			const imported = await downloadCheckpoint(
				root,
				full.jobs,
				process.env.GITHUB_ACTIONS
					? Infinity
					: invocationStart + budgetMs - publicationReserveMs,
				cancellation.signal,
			);
			remote = cancelled
				? "cancelled-during-transfer"
				: imported
					? "default-branch-checkpoint"
					: "unavailable-bounded-cold-fallback";
			if (imported) {
				if (imported.importedStages && imported.scheduling)
					scheduling = imported.scheduling;
				else {
					remote = "incompatible-default-branch-checkpoint-cold-fallback";
					console.warn(
						"Default-branch artifact has no compatible stages; bounded cold fallback",
					);
				}
			}
		}
		// Authentication is needed only for remote checkpoint transfer, never workers.
		delete process.env.GH_TOKEN;
		delete process.env.GITHUB_TOKEN;
		// A declared environment can invalidate a stage without a Git diff. Resolve
		// selection after imports so compatible remote evidence keeps changed scope.
		for (const job of jobs) {
			if (job.config.environmentKeys?.length && !restoreBaseline(job.context)) {
				job.mutate = job.sourceFiles;
				job.scope = "all";
			}
		}
		if (values.files) {
			const files = values.files.split(",");
			for (const file of files)
				if (!jobs.some((job) => job.sourceFiles.includes(file)))
					throw new Error(`File outside eligible scope: ${file}`);
			for (const job of jobs) {
				job.mutate = job.mutate.filter((file) => files.includes(file));
				job.scope = "representative";
			}
		}
		summary.remote = remote;
		start = performance.now();
		const deadline =
			(process.env.GITHUB_ACTIONS ? start : invocationStart) + budgetMs;
		const executionDeadline = deadline - publicationReserveMs;
		const ordered = orderWorkspaceStages(
			jobs,
			scheduling.cursor,
			(unit, integration) => {
				const state = current(unit, readBaseline);
				const discoveredFiles = state?.discovery?.selected;
				const selected = new Set(integration.mutate);
				return Boolean(
					state &&
						discoveredFiles &&
						integration.mutate.every((file) =>
							discoveredFiles.includes(file),
						) &&
						[...resultIndex(state.report).values()].every(
							(mutant) => !selected.has(mutant.file) || isProcessed(mutant),
						),
				);
			},
		);
		// Keep both stages together so integration can use the unit evidence and build.
		for (const [index, job] of ordered.entries()) {
			if (
				cancelled ||
				performance.now() >= executionDeadline ||
				survivorIds.length === survivorLimit
			)
				break;
			if (advancesSchedule)
				scheduling.cursor = ordered[(index + 1) % ordered.length].id;
			if (!job.mutate.length) continue;
			if (!preparation.has(job.workspace)) {
				const prepared = await prepareWorkspace(
					root,
					job.workspace,
					Math.min(quantumMs, executionDeadline - performance.now()),
				);
				preparation.set(job.workspace, prepared);
				if (prepared.outcome === "failed") summary.outcome = "failed";
				if (prepared.outcome === "cancelled") cancelled = true;
				if (cancelled) break;
			}
			if (preparation.get(job.workspace)?.outcome !== "completed") continue;
			const unitJob = full.jobs.find(
				(other) => other.workspace === job.workspace && other.suite === "unit",
			);
			const unit =
				job.suite === "integration" && unitJob
					? current(unitJob, readBaseline)
					: null;
			const unitMutants = [...resultIndex(unit?.report).values()];
			if (
				job.suite === "integration" &&
				unitJob &&
				(!unit ||
					!unitMutants.some(
						(m) =>
							job.mutate.includes(m.file) &&
							["Survived", "NoCoverage"].includes(m.status),
					))
			)
				continue;
			const before = current(job, readBaseline);
			let releaseLock: (() => void) | undefined;
			let result: Awaited<ReturnType<typeof runStage>> | undefined;
			try {
				if (job.suite === "integration" && !process.env.GITHUB_ACTIONS)
					releaseLock = await acquireMutationLock(
						Math.max(
							1,
							Math.min(15_000, executionDeadline - performance.now()),
						),
						cancellation.signal,
					);
				if (cancelled) break;
				const remaining = executionDeadline - performance.now();
				const visitMs = Math.min(quantumMs, remaining);
				const graceMs = Math.min(15_000, Math.floor(visitMs / 4));
				if (visitMs - graceMs < 500) {
					if (advancesSchedule) scheduling.cursor = job.id;
					break;
				}
				console.log(
					`Mutation stage ${job.id}; ${(visitMs / 1000).toFixed(2)}s slice including ${(graceMs / 1000).toFixed(2)}s shutdown; ${(remaining / 1000).toFixed(1)}s aggregate budget remaining`,
				);
				result = await runStage({
					...job,
					root,
					unit: unit?.report,
					shouldCancel: () => cancelled,
					signal: cancellation.signal,
					budgetMs: visitMs - graceMs,
					graceMs,
					output: survivorLimit
						? join(output, job.suite)
						: join(root, job.workspace, "reports/mutation", job.suite),
					survivors: survivorLimit
						? {
								limit: survivorLimit - survivorIds.length,
								deferredFiles:
									job.suite === "unit"
										? jobs.find(
												(other) =>
													other.workspace === job.workspace &&
													other.suite === "integration",
											)?.sourceFiles
										: undefined,
								unitSurvivors: unitMutants
									.filter(
										(mutant) =>
											mutant.status === "Survived" &&
											(mutant.testsCompleted ?? 0) > 0,
									)
									.map((mutant) => mutant.id),
							}
						: undefined,
				});
			} catch (caught) {
				const error = caught as NodeJS.ErrnoException & { status?: number };
				if (cancelled && error.name === "AbortError") break;
				throw error;
			} finally {
				releaseLock?.();
			}
			summary.stages.push(result.summary);
			if (survivorLimit) {
				// Keep diagnostic evidence for the next stage and summary in this process only.
				if (result.evidence) {
					diagnosticEvidence.set(job.context.key, result.evidence);
					survivorIds.push(...(result.summary.survivorIds ?? []));
				}
				if (result.summary.outcome === "failed") summary.outcome = "failed";
				if (result.summary.outcome === "cancelled") cancelled = true;
				continue;
			}
			baselines.delete(job.context.key);
			const after = current(job, readBaseline);
			const unitResults = resultIndex(unit?.report);
			const selectedEvidence = (state: StageEvidence | null) =>
				[...resultIndex(state?.report)]
					.filter(
						([id, mutant]) =>
							job.mutate.includes(mutant.file) &&
							(!unit ||
								["Survived", "NoCoverage"].includes(
									unitResults.get(id)?.status ?? "",
								)),
					)
					.map(([, mutant]) => mutant);
			const processed = (state: StageEvidence | null) =>
				selectedEvidence(state).filter(isProcessed).length;
			const prior = scheduling.attempts[job.id];
			const discoveredFiles = after?.discovery?.selected;
			const selectedComplete =
				discoveredFiles &&
				job.mutate.every((file) => discoveredFiles.includes(file)) &&
				selectedEvidence(after).every(isProcessed);
			const noProgress =
				processed(after) <= processed(before) && !selectedComplete;
			scheduling.attempts[job.id] = {
				inputDigest: job.context.inputDigest,
				noProgress: noProgress
					? (prior?.inputDigest === job.context.inputDigest
							? prior.noProgress
							: 0) + 1
					: 0,
			};
			if (scheduling.attempts[job.id].noProgress >= 2)
				console.warn(
					`Repeated lack of progress: ${job.id}; increase its CI quantum or diagnose startup/reset costs`,
				);
			if (result.summary.outcome === "failed") summary.outcome = "failed";
			if (result.summary.outcome === "cancelled") cancelled = true;
		}
	} catch (caught) {
		const error = caught as NodeJS.ErrnoException & { status?: number };
		summary.outcome = "failed";
		summary.error = error.stack;
		console.error(error.stack);
	} finally {
		delete process.env.GH_TOKEN;
		delete process.env.GITHUB_TOKEN;
		try {
			const publicationStart = performance.now();
			summary.workspaces = summarize(full.jobs, false, full.jobs, readBaseline);
			const selected = summarize(jobs, true, full.jobs, readBaseline).map(
				(workspace) => {
					const prepared = preparation.get(workspace.workspace);
					return {
						...workspace,
						preparation: prepared,
						complete:
							workspace.complete &&
							(!workspace.eligibleSourceFiles ||
								prepared?.outcome === "completed"),
					};
				},
			);
			summary.selectedWorkspaces = selected;
			summary.processed = selected.reduce((n, w) => n + w.processed, 0);
			summary.total = selected.reduce((n, w) => n + w.total, 0);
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
			if (selected.some((workspace) => workspace.counts.RuntimeError))
				summary.outcome = "failed";
			if (summary.outcome !== "failed") {
				if (cancelled) summary.outcome = "cancelled";
				else if (!jobs.some((job) => job.mutate.length))
					summary.outcome = "no-changes";
				else if (!summary.selectedScopeComplete) summary.outcome = "incomplete";
			}
			if (survivorLimit) {
				const verified = new Map(
					selected
						.flatMap((workspace) => workspace.mutants)
						.filter((mutant) => mutant.status === "Survived")
						.map((mutant) => [mutant.id, mutant]),
				);
				const mutants = survivorIds.flatMap((id) => verified.get(id) ?? []);
				summary.survivors = { limit: survivorLimit, mutants };
				if (!["failed", "cancelled"].includes(summary.outcome)) {
					if (mutants.length === survivorLimit)
						summary.outcome = "survivor-limit-reached";
					else if (
						summary.stages.some((stage) => stage.outcome === "budget-exhausted")
					)
						summary.outcome = "incomplete";
				}
				if (summary.outcome === "incomplete") {
					summary.diagnostic =
						summary.stages.find(
							(stage: { diagnostic?: string }) => stage.diagnostic,
						)?.diagnostic ??
						"The run ended before the selected mutation scope was complete";
				}
				if (summary.outcome !== "completed") {
					for (const workspace of [...selected, ...summary.workspaces])
						workspace.mutationScore = null;
				}
			} else {
				summary.scheduling = scheduling;
				try {
					publishCheckpoint(
						root,
						full.jobs,
						scheduling,
						join(run, "checkpoint.json"),
						readPublishedBaseline,
					);
					atomicCopy(
						join(run, "checkpoint.json"),
						join(output, "checkpoint.json"),
					);
					summary.checkpointSaved = true;
				} catch (caught) {
					const error = caught as NodeJS.ErrnoException & { status?: number };
					summary.outcome = "failed";
					summary.publicationError = error.message;
				}
			}
			// Signals received during synchronous publication need an event-loop
			// turn before their listeners can update the outcome.
			await new Promise((resolve) => setImmediate(resolve));
			if (cancelled && summary.outcome !== "failed")
				summary.outcome = "cancelled";
			summary.publicationSeconds =
				(performance.now() - publicationStart) / 1000;
			summary.elapsedSeconds =
				(performance.now() -
					(process.env.GITHUB_ACTIONS ? start : invocationStart)) /
				1000;
			atomicJson(join(run, "summary.json"), summary);
			atomicCopy(join(run, "summary.json"), join(output, "summary.json"));
			await new Promise((resolve) => setImmediate(resolve));
			if (cancelled && !["failed", "cancelled"].includes(summary.outcome)) {
				summary.outcome = "cancelled";
				atomicJson(join(run, "summary.json"), summary);
				atomicCopy(join(run, "summary.json"), join(output, "summary.json"));
			}
			if (summary.survivors) {
				console.log(
					`Mutation ${summary.outcome}. Found ${summary.survivors.mutants.length}/${survivorLimit} requested survivors in ${jobs[0].workspace}.`,
				);
				for (const { file, location, mutatorName, replacement } of summary
					.survivors.mutants) {
					console.log(
						`  ${jobs[0].workspace}/${file}:${location.start.line}:${location.start.column} ${mutatorName} ${JSON.stringify(replacement)}`,
					);
				}
				if (summary.diagnostic) console.log(summary.diagnostic);
				console.log(`Report ${join(output, "summary.json")}`);
			} else {
				console.log(
					`Mutation ${summary.outcome}: ${summary.processed}/${summary.total} discovered mutations processed; full baseline ${summary.fullBaselineComplete ? "complete" : "incomplete"}; checkpoint ${summary.checkpointSaved ? "saved" : "unavailable"}`,
				);
			}
		} finally {
			process.removeListener("SIGINT", cancel);
			process.removeListener("SIGTERM", cancel);
		}
	}
	return summary.outcome === "failed"
		? 1
		: cancelled
			? 130
			: summary.outcome === "incomplete"
				? 2
				: 0;
}
