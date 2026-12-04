import { readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	appendRow,
	type Clock,
	object,
	parseJson,
	readText,
	type SourceStatus,
	stat,
	warn,
	writeJson,
} from "./files.ts";

export const runsSource = "turbo-runs.json";
export const cacheSource = "turbo-cache.json";
const stepSnapshots = ".turbo-cache-steps.jsonl";

function cacheSettings() {
	const env = process.env;
	const credentials = Boolean(
		env.TURBO_TOKEN && (env.TURBO_TEAM || env.TURBO_TEAMID),
	);
	const requested = env.TURBO_CACHE;
	const force = env.TURBO_FORCE === "true" || env.TURBO_FORCE === "1";
	const remoteOnly =
		env.TURBO_REMOTE_ONLY === "true" || env.TURBO_REMOTE_ONLY === "1";
	const readOnly =
		env.TURBO_REMOTE_CACHE_READ_ONLY === "true" ||
		env.TURBO_REMOTE_CACHE_READ_ONLY === "1";
	const unknown = {
		local: null,
		remote: null,
		credentials_configured: credentials,
	};
	const configured = { local: "rw", remote: "rw" };

	if (requested !== undefined) {
		if (remoteOnly || readOnly) return unknown;
		configured.local = configured.remote = "";
		const seen = new Set<string>();
		for (const pair of requested ? requested.split(",") : []) {
			const match = /^(local|remote):(rw|wr|r|w)?$/.exec(pair);
			if (!match) return unknown;
			const [, location, mode] = match;
			if (seen.has(location)) return unknown;
			seen.add(location);
			const settings = mode === "wr" ? "rw" : (mode ?? "");
			if (location === "local") configured.local = settings;
			else configured.remote = settings;
		}
	}
	const local = remoteOnly ? "" : configured.local;
	let remote = credentials ? configured.remote : "";
	if (force) remote = remote.replace("r", "");
	if (readOnly) remote = remote.replace("w", "");
	return {
		local: force ? local.replace("r", "") : local,
		remote,
		credentials_configured: credentials,
		overrides: {
			cache: requested === undefined ? null : configured,
			force,
			remote_only: remoteOnly,
			remote_read_only: readOnly,
		},
	};
}

export function recordCacheStep(directory: string, step: string, clock: Clock) {
	appendRow(join(directory, stepSnapshots), {
		step,
		clock,
		...cacheSettings(),
	});
}

export function collectCacheSettings(
	directory: string,
	expectedStep: string | undefined,
): SourceStatus {
	const steps: Record<string, unknown>[] = [];
	let partial = false;
	const path = join(directory, stepSnapshots);
	const data = readText(path);
	if (data === null && stat(path)) partial = true;
	for (const line of (data ?? "").split("\n").filter(Boolean)) {
		try {
			const snapshot = object(parseJson(line));
			if (typeof snapshot.step !== "string")
				throw new Error("Missing step name");
			steps.push(snapshot);
		} catch {
			partial = true;
		}
	}
	if (partial) warn("Could not read all Turbo cache step settings.");
	const missingStep =
		expectedStep && !steps.some((snapshot) => snapshot.step === expectedStep);
	if (missingStep) warn("The Turbo cache step snapshot is unavailable.");
	try {
		writeJson(join(directory, cacheSource), {
			job: cacheSettings(),
			step_overrides: steps,
			...(missingStep ? { missing_step_overrides: [expectedStep] } : {}),
		});
	} catch {
		warn("Could not write Turbo cache settings.");
		return "missing";
	}
	return partial || missingStep ? "partial" : "available";
}

export function collectSummaries(
	workspace: string,
	destination: string,
): SourceStatus {
	const directory = join(workspace, ".turbo", "runs");
	const runs: string[] = [];
	let partial = false;
	let names: string[];
	try {
		names = readdirSync(directory)
			.filter((name) => name.endsWith(".json"))
			.sort();
	} catch {
		return "missing";
	}
	for (const name of names) {
		const path = join(directory, name);
		try {
			const text = stat(path)?.isFile() ? readText(path) : null;
			const run = text === null ? null : object(parseJson(text));
			if (!run || !Array.isArray(run.tasks))
				throw new Error("Invalid Turbo run summary");
			runs.push(JSON.stringify(run));
		} catch {
			warn(
				"Could not read a Turbo run summary. Keeping the available summaries.",
			);
			partial = true;
		}
	}
	if (!runs.length) return "missing";
	try {
		const temporary = `${destination}.tmp`;
		writeFileSync(temporary, `{"runs":[${runs.join(",")}]}\n`);
		renameSync(temporary, destination);
	} catch {
		warn("Could not write Turbo run summaries.");
		return "missing";
	}
	return partial ? "partial" : "available";
}
