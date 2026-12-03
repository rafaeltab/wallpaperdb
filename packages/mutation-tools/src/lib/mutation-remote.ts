import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import {
	mkdtempSync,
	existsSync,
	rmSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importBaseline } from "./mutation-state.ts";
import {
	importCheckpoint,
	type CheckpointScheduling,
} from "./mutation-checkpoint.ts";

const execFileAsync = promisify(execFile);
type WorkflowRun = { databaseId: number; createdAt: string; event: string };
const events = ["schedule", "workflow_dispatch", "push"];
const runListArgs = (branch: string, event: string) => [
	"run",
	"list",
	"--workflow",
	"mutation.yml",
	"--branch",
	branch,
	"--status",
	"success",
	"--event",
	event,
	"--limit",
	"5",
	"--json",
	"databaseId,event,createdAt",
];
const downloadArgs = (runId: number, directory: string) => [
	"run",
	"download",
	String(runId),
	"--name",
	"mutation-checkpoint",
	"--dir",
	directory,
];

function commandTimeout(deadline: number) {
	const remaining = deadline - performance.now();
	if (remaining <= 0) throw new Error("Checkpoint transfer deadline expired");
	return Math.max(1, Math.min(10_000, Math.floor(remaining)));
}

function newestTrustedRuns(runs: WorkflowRun[]) {
	return [
		...new Map(
			runs
				.filter((run) => events.includes(run.event))
				.map((run) => [run.databaseId, run]),
		).values(),
	]
		.sort(
			(a, b) =>
				(b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
				b.databaseId - a.databaseId,
		)
		.slice(0, 5);
}
function trustedRuns(gh: (...args: string[]) => string, branch: string) {
	return newestTrustedRuns(
		events.flatMap((event) => JSON.parse(gh(...runListArgs(branch, event)))),
	);
}

/** One repository artifact transfer, with an aggregate deadline outside execution. */
export async function downloadCheckpoint(
	root: string,
	jobs: Parameters<typeof importCheckpoint>[1],
	invocationDeadline = Infinity,
	signal: AbortSignal | undefined,
) {
	const importedStages = new Set<string>();
	let scheduling: CheckpointScheduling | undefined;
	let validArtifact = false;
	await visitCheckpoints(root, invocationDeadline, signal, (file: string) => {
		const imported = importCheckpoint(root, jobs, file);
		validArtifact = true;
		if (imported.importedStages) scheduling ??= imported.scheduling;
		for (const job of jobs.filter(
			({ id, context }) => imported.stages[id]?.key === context.key,
		))
			importedStages.add(job.id);
		// Keep searching for compatible stages omitted by a newer artifact.
		return false;
	});
	if (validArtifact) return { importedStages: importedStages.size, scheduling };
	if (signal?.aborted) return false;
	console.warn(
		"No valid default-branch checkpoint available within 45 seconds; bounded cold fallback",
	);
	return false;
}

type AsyncGh = (...args: string[]) => Promise<string>;

function cancellableGh(
	root: string,
	deadline: number,
	signal: AbortSignal | undefined,
): AsyncGh {
	return async (...args) => {
		signal?.throwIfAborted();
		const request = execFileAsync("gh", args, {
			cwd: root,
			encoding: "utf8",
			signal,
			killSignal: "SIGKILL",
			timeout: commandTimeout(deadline),
		});
		// Abort can reject before the child is reaped and its pipes are closed.
		const closed = new Promise((resolve) =>
			request.child.once("close", resolve),
		);
		try {
			return (await request).stdout;
		} finally {
			await closed;
		}
	};
}

async function listTrustedRuns(gh: AsyncGh) {
	const repo = JSON.parse(
		await gh("repo", "view", "--json", "defaultBranchRef"),
	);
	const runs: WorkflowRun[] = [];
	for (const event of events)
		runs.push(
			...JSON.parse(
				await gh(...runListArgs(repo.defaultBranchRef.name, event)),
			),
		);
	return newestTrustedRuns(runs);
}

async function visitDownloadedCheckpoint(
	gh: AsyncGh,
	run: WorkflowRun,
	temp: string,
	visit: (file: string) => boolean,
) {
	try {
		const directory = join(temp, String(run.databaseId));
		await gh(...downloadArgs(run.databaseId, directory));
		return visit(join(directory, "checkpoint.json"));
	} catch {
		// One expired, missing or invalid artifact should not block an older one.
		return false;
	}
}

async function visitCheckpoints(
	root: string,
	invocationDeadline: number,
	signal: AbortSignal | undefined,
	visit: (file: string) => boolean,
) {
	const temp = mkdtempSync(join(tmpdir(), "mutation-repository-download-"));
	const deadline = Math.min(performance.now() + 45_000, invocationDeadline);
	const gh = cancellableGh(root, deadline, signal);
	try {
		const runs = await listTrustedRuns(gh);
		for (const run of runs) {
			if (performance.now() >= deadline || signal?.aborted) break;
			if (await visitDownloadedCheckpoint(gh, run, temp, visit)) return true;
		}
	} catch {
		/* Offline and inaccessible repositories use local progress. */
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
	return false;
}

function importStandalone(
	context: ReturnType<typeof import("./mutation-state.ts").mutationContext>,
	file: string,
) {
	if (!existsSync(file)) return false;
	const checkpoint = JSON.parse(readFileSync(file, "utf8"));
	const stage = checkpoint.stages
		? checkpoint.stages[`${context.workspace}:${context.suite}`]
		: checkpoint;
	if (!stage) return false;
	// Accept both the cumulative repository envelope and standalone snapshots.
	const selected = `${file}.stage.json`;
	writeFileSync(selected, JSON.stringify(stage));
	return importBaseline(context, selected);
}

export async function downloadBaselineCancellable(
	context: ReturnType<typeof import("./mutation-state.ts").mutationContext>,
	invocationDeadline = Infinity,
	signal: AbortSignal | undefined,
) {
	const imported = await visitCheckpoints(
		context.root,
		invocationDeadline,
		signal,
		(file: string) => importStandalone(context, file),
	);
	if (!imported && !signal?.aborted)
		console.warn(
			"No compatible CI baseline available. Continuing with local state; --offline skips GitHub.",
		);
	return imported;
}

function importDownloadedBaseline(
	gh: (...args: string[]) => string,
	run: WorkflowRun,
	directory: string,
	context: Parameters<typeof importStandalone>[0],
) {
	try {
		gh(...downloadArgs(run.databaseId, directory));
		return importStandalone(context, join(directory, "checkpoint.json"));
	} catch {
		/* Expired or missing artifact. Try the next successful run. */
		return false;
	}
}

/** Only successful default-branch runs may seed another checkout. */
export function downloadBaseline(
	context: ReturnType<typeof import("./mutation-state.ts").mutationContext>,
	invocationDeadline = Infinity,
) {
	const temp = mkdtempSync(join(tmpdir(), "mutation-download-"));
	const deadline = Math.min(performance.now() + 45_000, invocationDeadline);
	const gh = (...args: string[]) =>
		execFileSync("gh", args, {
			cwd: context.root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: commandTimeout(deadline),
		});
	try {
		const branch = JSON.parse(gh("repo", "view", "--json", "defaultBranchRef"))
			.defaultBranchRef.name;
		const runs = trustedRuns(gh, branch);
		for (const run of runs) {
			if (performance.now() >= deadline) break;
			const directory = join(temp, String(run.databaseId));
			if (importDownloadedBaseline(gh, run, directory, context)) return true;
		}
	} catch {
		console.warn(
			"No compatible CI baseline available. Continuing with local state; --offline skips GitHub.",
		);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
	return false;
}
