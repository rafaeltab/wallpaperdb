import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { type IncomingMessage, request } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	appendRow,
	clock,
	object,
	parseJson,
	type SourceStatus,
	stat,
	warn,
} from "./files.ts";

const eventsSource = "docker-events.jsonl";
const samplesSource = "docker-samples.jsonl";
export const runtimeSources = [eventsSource, samplesSource];
const lifecycleEvents = new Set([
	"create",
	"start",
	"die",
	"stop",
	"restart",
	"destroy",
	"oom",
]);
const requestTimeout = 2000;

function socketPath() {
	let host = process.env.DOCKER_HOST;
	if (process.env.DOCKER_CONTEXT || !host) {
		host = execFileSync(
			"docker",
			["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
			{
				encoding: "utf8",
				timeout: requestTimeout,
			},
		).trim();
	}
	if (!host.startsWith("unix:///"))
		throw new Error("Docker runtime capture requires a local Unix socket");
	return host.slice("unix://".length);
}

function mark(directory: string, name: string, state: "ready" | "partial") {
	writeFileSync(join(directory, `.${name}.${state}`), "");
}

function readEngine(socketPath: string, endpoint: string, signal: AbortSignal) {
	return new Promise<IncomingMessage>((resolve, reject) => {
		const client = request(
			{ socketPath, path: `/v1.44${endpoint}`, signal, agent: false },
			resolve,
		);
		client.once("error", reject);
		client.end();
	});
}

function lifecycleEvent(line: string) {
	const event = object(
		JSON.parse(line, (key, value: unknown, context?: { source: string }) =>
			key === "timeNano" && typeof value === "number" && context
				? Number(BigInt(context.source) / 1_000_000n)
				: value,
		),
	);
	const action = event.Action;
	if (event.Type !== "container") return null;
	if (typeof action !== "string")
		throw new Error("Missing Docker event action");
	if (!lifecycleEvents.has(action) && !action.startsWith("health_status: "))
		return null;
	const actor = object(event.Actor);
	const attributes = object(actor.Attributes ?? {});
	if (typeof actor.ID !== "string" || typeof event.timeNano !== "number") {
		throw new Error("Missing Docker event identity or time");
	}
	return {
		timestamp_ms: event.timeNano,
		container_id: actor.ID,
		action,
		name: attributes.name ?? null,
		image: attributes.image ?? null,
		compose_service: attributes["com.docker.compose.service"] ?? null,
		exit_code: attributes.exitCode ?? null,
	};
}

async function collectEvents(
	directory: string,
	socket: string,
	since: string,
	controller: AbortController,
) {
	const query = new URLSearchParams({
		since,
		filters: JSON.stringify({ type: ["container"] }),
	});
	const timer = setTimeout(
		() => controller.abort(new Error("Docker event stream timed out")),
		requestTimeout,
	);
	const path = join(directory, eventsSource);
	let pending = "";
	function record(line: string) {
		try {
			const event = lifecycleEvent(line);
			if (event) appendRow(path, event);
		} catch {
			mark(directory, eventsSource, "partial");
		}
	}
	try {
		const response = await readEngine(
			socket,
			`/events?${query}`,
			controller.signal,
		);
		clearTimeout(timer);
		if (response.statusCode !== 200) {
			response.destroy();
			throw new Error("Docker event stream is unavailable");
		}
		writeFileSync(path, "");
		mark(directory, eventsSource, "ready");
		response.setEncoding("utf8");
		for await (const chunk of response) {
			const lines = (pending + chunk).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) record(line);
		}
		if (pending.trim()) record(pending);
		mark(directory, eventsSource, "partial");
	} catch {
		if (
			!controller.signal.aborted ||
			(controller.signal.reason instanceof Error &&
				controller.signal.reason.name !== "AbortError")
		) {
			mark(directory, eventsSource, "partial");
		}
	} finally {
		clearTimeout(timer);
	}
}

async function engineJson(socket: string, endpoint: string) {
	const response = await readEngine(
		socket,
		endpoint,
		AbortSignal.timeout(requestTimeout),
	);
	if (response.statusCode !== 200) {
		response.destroy();
		// A container can exit between listing and sampling.
		if (
			endpoint.endsWith("one-shot=true") &&
			(response.statusCode === 404 || response.statusCode === 409)
		)
			return null;
		throw new Error("Docker resource counters are unavailable");
	}
	let body = "";
	response.setEncoding("utf8");
	for await (const chunk of response) body += chunk;
	return parseJson(body);
}

function counterTotal(entries: Record<string, unknown>[], key: string) {
	const values = entries.flatMap((entry) =>
		typeof entry[key] === "number" ? [entry[key]] : [],
	);
	return values.length
		? values.reduce((total, value) => total + value, 0)
		: null;
}

function resourceSample(containerId: string, stats: Record<string, unknown>) {
	const read = stats.read;
	if (typeof read !== "string" || !read || read.startsWith("0001-"))
		return null;
	const cpu = object(object(stats.cpu_stats ?? {}).cpu_usage ?? {});
	const memory = object(stats.memory_stats ?? {});
	const rawDisk =
		object(stats.blkio_stats ?? {}).io_service_bytes_recursive ?? [];
	if (!Array.isArray(rawDisk)) throw new Error("Invalid Docker disk counters");
	const disk = rawDisk.map(object);
	const networks = Object.values(object(stats.networks ?? {})).map(object);
	return {
		clock: clock(),
		engine_read_at: read,
		container_id: containerId,
		cpu_usage_ns: cpu.total_usage ?? null,
		memory_usage_bytes: memory.usage ?? null,
		memory_limit_bytes: memory.limit ?? null,
		block_read_bytes: counterTotal(
			disk.filter(
				(entry) =>
					typeof entry.op === "string" && entry.op.toLowerCase() === "read",
			),
			"value",
		),
		block_write_bytes: counterTotal(
			disk.filter(
				(entry) =>
					typeof entry.op === "string" && entry.op.toLowerCase() === "write",
			),
			"value",
		),
		network_rx_bytes: counterTotal(networks, "rx_bytes"),
		network_tx_bytes: counterTotal(networks, "tx_bytes"),
	};
}

async function sampleContainers(
	directory: string,
	socket: string,
	finished: () => boolean,
) {
	let containers: unknown[];
	try {
		const data = await engineJson(socket, "/containers/json");
		if (!Array.isArray(data)) throw new Error("Invalid Docker container list");
		containers = data;
		mark(directory, samplesSource, "ready");
	} catch {
		mark(directory, samplesSource, "partial");
		return;
	}
	for (const container of containers) {
		if (finished()) break;
		try {
			const id = object(container).Id;
			if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
				throw new Error("Invalid Docker container ID");
			const stats = await engineJson(
				socket,
				`/containers/${id}/stats?stream=false&one-shot=true`,
			);
			const row = stats === null ? null : resourceSample(id, object(stats));
			if (row) appendRow(join(directory, samplesSource), row);
		} catch {
			mark(directory, samplesSource, "partial");
		}
	}
}

export async function collectRuntime(directory: string, since: string) {
	const socket = socketPath();
	const controller = new AbortController();
	const finished = () =>
		!existsSync(directory) || existsSync(join(directory, ".stop"));
	writeFileSync(join(directory, samplesSource), "");
	const events = collectEvents(directory, socket, since, controller);
	try {
		let next = 0;
		while (!finished()) {
			const now = performance.now();
			if (now >= next) {
				await sampleContainers(directory, socket, finished);
				next = now + 5000;
			}
			await sleep(100);
		}
	} finally {
		// Let the stream drain events from the workload's final teardown.
		await sleep(250);
		controller.abort();
		await events;
	}
}

export function runtimeStates(directory: string, stopped: boolean) {
	return Object.fromEntries(
		runtimeSources.map((name) => {
			let state: SourceStatus = "available";
			if (
				!existsSync(join(directory, `.${name}.ready`)) ||
				!stat(join(directory, name))?.isFile()
			) {
				state = "missing";
			} else if (!stopped || existsSync(join(directory, `.${name}.partial`))) {
				state = "partial";
			}
			if (state !== "available")
				warn(`Docker runtime source ${name} is ${state}.`);
			return [name, state];
		}),
	);
}
