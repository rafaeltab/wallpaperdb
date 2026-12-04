import { spawnSync } from "node:child_process";
import {
	type Clock,
	object,
	parseJson,
	type SourceStatus,
	warn,
	writeJson,
} from "./files.ts";

export const buildsSource = "docker-builds.json";
const buildFields = [
	"name",
	"completed_at",
	"status",
	"total_steps",
	"completed_steps",
	"cached_steps",
];

function history(...args: string[]) {
	const { stdout, stderr, status } = spawnSync(
		"docker",
		["buildx", "history", ...args],
		{
			encoding: "utf8",
			timeout: 5000,
			maxBuffer: 32 * 1024 * 1024,
		},
	);
	return { stdout: stdout ?? "", stderr: stderr ?? "", complete: status === 0 };
}

function* jsonRecords(data: string) {
	for (const line of data.trim().split("\n").filter(Boolean)) {
		try {
			yield object(parseJson(line));
		} catch {
			yield null;
		}
	}
}

function vertexTimings(builder: string, ref: string) {
	// Buildx writes rawjson solve updates to stderr, alongside diagnostics.
	const result = history(
		"logs",
		"--builder",
		builder,
		"--progress",
		"rawjson",
		ref,
	);
	let complete = result.complete;
	const vertices = new Map<
		string,
		{
			digest: string;
			name: string | null;
			started_at: string | null;
			completed_at: string | null;
			cached: boolean | null;
			failed: boolean;
		}
	>();
	const lines = result.stderr
		.split("\n")
		.filter((line) => line.trimStart().startsWith("{"));
	for (const update of jsonRecords(lines.join("\n"))) {
		const updates: unknown = update?.vertexes ?? [];
		if (!update || !Array.isArray(updates)) {
			complete = false;
			continue;
		}
		for (const rawVertex of updates) {
			try {
				const vertex = object(rawVertex);
				const digest = vertex.digest;
				if (typeof digest !== "string")
					throw new Error("Missing vertex digest");
				const timing = vertices.get(digest) ?? {
					digest,
					name: null,
					started_at: null,
					completed_at: null,
					cached: null,
					failed: false,
				};
				if (typeof vertex.name === "string") timing.name = vertex.name;
				if (typeof vertex.started === "string")
					timing.started_at = vertex.started;
				if (typeof vertex.completed === "string")
					timing.completed_at = vertex.completed;
				timing.failed ||= Boolean(vertex.error);
				if (timing.failed) timing.cached = null;
				else if (vertex.cached === true) timing.cached = true;
				// BuildKit's rawjson omits false fields.
				else if (timing.completed_at && timing.cached === null)
					timing.cached = false;
				vertices.set(digest, timing);
			} catch {
				complete = false;
			}
		}
	}
	const status: SourceStatus = vertices.size
		? complete
			? "available"
			: "partial"
		: "missing";
	return { vertices: [...vertices.values()], vertices_status: status };
}

export function collectBuilds(
	destination: string,
	startClock: Clock | null,
): SourceStatus {
	if (!startClock) {
		warn("Docker build history is unavailable without a capture start time.");
		return "missing";
	}
	const start = Date.parse(startClock.timestamp);
	const result = history("ls", "--format", "json", "--no-trunc");
	let complete = result.complete;
	const builds = [];
	for (const record of jsonRecords(result.stdout)) {
		const ref = record?.ref;
		const createdAt =
			typeof record?.created_at === "string"
				? Date.parse(record.created_at)
				: NaN;
		if (
			!record ||
			typeof ref !== "string" ||
			!/^[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(ref) ||
			!Number.isFinite(createdAt)
		) {
			complete = false;
			continue;
		}
		if (createdAt < start) continue;
		const [builder, , id] = ref.split("/");
		const fields = Object.fromEntries(
			buildFields.flatMap((key) => {
				const value = record[key];
				return typeof value === "string" ||
					(typeof value === "number" && Number.isInteger(value))
					? [[key, value]]
					: [];
			}),
		);
		const timings = vertexTimings(builder, id);
		complete &&=
			timings.vertices_status === "available" && "completed_at" in fields;
		builds.push({ ref, created_at: record.created_at, ...fields, ...timings });
	}
	if (!builds.length) {
		warn("No Docker build history was available for this capture.");
		return "missing";
	}
	try {
		writeJson(destination, { builds });
	} catch {
		warn("Could not write Docker build timings.");
		return "missing";
	}
	if (!complete)
		warn("Some Docker build history or layer timings were unavailable.");
	return complete ? "available" : "partial";
}
