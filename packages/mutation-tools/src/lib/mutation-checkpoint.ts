import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Baseline } from "./mutation-types.ts";
import {
	git,
	type mutationContext,
	importBaseline,
	restoreBaseline,
	validateBaseline,
} from "./mutation-state.ts";

type CheckpointJob = {
	id: string;
	context: ReturnType<typeof mutationContext>;
};
export type CheckpointScheduling = {
	cursor: string | null;
	attempts: Record<string, { inputDigest: string; noProgress: number }>;
};
type Checkpoint = {
	version: 1;
	scheduling: CheckpointScheduling;
	stages: Record<string, Baseline>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const isStageId = (value: unknown) =>
	typeof value === "string" &&
	/^(?:apps|packages)\/[a-z0-9-]+:(?:unit|integration)$/.test(value);
const isDigest = (value: unknown) =>
	typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function atomicJson(file: string, value: unknown) {
	mkdirSync(join(file, ".."), { recursive: true });
	const temp = `${file}.${randomUUID()}.tmp`;
	writeFileSync(temp, JSON.stringify(value, null, 2));
	renameSync(temp, file);
}
export function atomicCopy(source: string, destination: string) {
	mkdirSync(join(destination, ".."), { recursive: true });
	const temp = `${destination}.${randomUUID()}.tmp`;
	copyFileSync(source, temp);
	renameSync(temp, destination);
}
export function checkpointDirectory(root: string) {
	return join(
		git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"),
		"mutation",
		"repository-v1",
	);
}
function validSchedulingAttempt(attempt: unknown) {
	return (
		isRecord(attempt) &&
		isDigest(attempt.inputDigest) &&
		typeof attempt.noProgress === "number" &&
		Number.isSafeInteger(attempt.noProgress) &&
		attempt.noProgress >= 0
	);
}

function validateScheduling(scheduling: Record<string, unknown>) {
	const { cursor, attempts } = scheduling;
	if ((cursor !== null && !isStageId(cursor)) || !isRecord(attempts))
		throw new Error("Invalid checkpoint scheduling");
	for (const [id, attempt] of Object.entries(attempts))
		if (!isStageId(id) || !validSchedulingAttempt(attempt))
			throw new Error(`Invalid checkpoint scheduling attempt: ${id}`);
}

export function validateCheckpoint(
	state: unknown,
): asserts state is Checkpoint {
	if (
		!isRecord(state) ||
		state.version !== 1 ||
		!isRecord(state.stages) ||
		!isRecord(state.scheduling)
	)
		throw new Error("Invalid repository checkpoint");
	validateScheduling(state.scheduling);
	for (const [id, stage] of Object.entries(state.stages)) {
		if (!isStageId(id)) throw new Error(`Invalid checkpoint stage: ${id}`);
		validateBaseline(stage as Baseline);
	}
}

export function importCheckpoint(
	root: string,
	jobs: CheckpointJob[],
	file: string,
) {
	const state: unknown = JSON.parse(readFileSync(file, "utf8"));
	validateCheckpoint(state);
	let importedStages = 0;
	const incompatibleStages = [];
	for (const job of jobs) {
		const stage = state.stages[job.id];
		if (!stage) continue;
		if (stage.key !== job.context.key) {
			const fields = [
				"runtime",
				"tools",
				"configDigest",
				"externalInputsDigest",
				"environmentDigest",
			];
			const reasons = fields.filter(
				(field) =>
					JSON.stringify(stage.compatibility?.[field]) !==
					JSON.stringify(
						job.context.compatibility?.[
							field as keyof typeof job.context.compatibility
						],
					),
			);
			incompatibleStages.push({ stage: job.id, reasons });
			continue;
		}
		// importBaseline validates portable paths again and publishes atomically.
		const temp = join(checkpointDirectory(root), `${randomUUID()}.stage.tmp`);
		mkdirSync(checkpointDirectory(root), { recursive: true });
		writeFileSync(temp, JSON.stringify(stage));
		try {
			importBaseline(job.context, temp);
			importedStages++;
		} finally {
			rmSync(temp);
		}
	}
	if (incompatibleStages.length)
		console.warn(
			`Incompatible checkpoint stages: ${JSON.stringify(incompatibleStages)}`,
		);
	return { ...state, importedStages, incompatibleStages };
}

export function restoreScheduling(root: string): CheckpointScheduling {
	const directory = checkpointDirectory(root);
	if (!existsSync(directory)) return { cursor: null, attempts: {} };
	for (const name of readdirSync(directory)
		.filter((file) => file.endsWith(".json"))
		.sort()
		.reverse()) {
		try {
			const state: unknown = JSON.parse(
				readFileSync(join(directory, name), "utf8"),
			);
			validateCheckpoint(state);
			return state.scheduling;
		} catch {
			/* A failed publication never replaces an older valid snapshot. */
		}
	}
	return { cursor: null, attempts: {} };
}

/** Rotate workspace visits without losing a runnable integration continuation. */
export function orderWorkspaceStages<
	Job extends { id: string; workspace: string; suite: string },
>(
	jobs: Job[],
	cursor: string | null,
	unitEvidenceReady: (unit: Job, integration: Job) => boolean,
) {
	const workspaces = [...new Set(jobs.map((job) => job.workspace))];
	const scheduledWorkspace = jobs.find((job) => job.id === cursor)?.workspace;
	const start =
		scheduledWorkspace === undefined
			? 0
			: workspaces.indexOf(scheduledWorkspace);
	return [...workspaces.slice(start), ...workspaces.slice(0, start)].flatMap(
		(workspace) => {
			const stages = jobs
				.filter((job) => job.workspace === workspace)
				.sort((a, b) => b.suite.localeCompare(a.suite));
			const [unit, integration] = stages;
			if (integration?.id === cursor && unitEvidenceReady(unit, integration))
				return [integration, unit];
			return stages;
		},
	);
}

export function publishCheckpoint(
	root: string,
	jobs: CheckpointJob[],
	scheduling: CheckpointScheduling,
	destination: string,
	readBaseline: (
		context: CheckpointJob["context"],
	) => Baseline | null = restoreBaseline,
) {
	const stages: Record<string, Baseline> = {};
	for (const job of jobs) {
		const stage = readBaseline(job.context);
		if (!stage) continue;
		stages[job.id] = { ...stage, report: { ...stage.report } };
		delete stages[job.id].report.projectRoot;
	}
	const state = {
		version: 1,
		commit: git(root, "rev-parse", "HEAD"),
		createdAt: new Date().toISOString(),
		scheduling,
		stages,
	};
	validateCheckpoint(state);
	const file = join(
		checkpointDirectory(root),
		`${Date.now()}-${randomUUID()}.json`,
	);
	atomicJson(file, state);
	atomicCopy(file, destination);
	return state;
}
