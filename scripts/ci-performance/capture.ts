import { spawn } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { buildsSource, collectBuilds } from "./docker-builds.ts";
import {
	collectRuntime,
	runtimeSources,
	runtimeStates,
} from "./docker-runtime.ts";
import {
	appendRow,
	type Clock,
	clock,
	object,
	parseJson,
	type RunnerProfile,
	type SourceStatus,
	stat,
	warn,
	writeJson,
} from "./files.ts";
import { cgroups, metadata, runnerSampler } from "./runner.ts";
import {
	cacheSource,
	collectCacheSettings,
	collectSummaries,
	recordCacheStep,
	runsSource,
} from "./turbo.ts";
import { writeZip } from "./zip.ts";

const env = process.env;
const sampleInterval = 1000;
const metadataSource = "runner-metadata.json";
const samplesSource = "runner-samples.jsonl";
const jobSource = "github-job.json";
const baseSources = [metadataSource, samplesSource, jobSource];
const reserved = new Set([
	...baseSources,
	"manifest.json",
	runsSource,
	cacheSource,
	buildsSource,
	...runtimeSources,
]);
const cli = fileURLToPath(import.meta.url);

function requiredEnv(name: string) {
	const value = env[name];
	if (!value) throw new Error(`Missing ${name}`);
	return value;
}

function commandFile(variable: string, key: string, value: string) {
	appendFileSync(requiredEnv(variable), `${key}=${value}\n`);
}

function newDirectory() {
	return mkdtempSync(join(requiredEnv("RUNNER_TEMP"), "ci-performance-"));
}

async function startWorker(
	directory: string,
	worker: string,
	...args: string[]
) {
	const log = openSync(join(directory, `.${worker}.log`), "w");
	try {
		const child = spawn(process.execPath, [cli, worker, directory, ...args], {
			detached: true,
			stdio: ["ignore", log, log],
		});
		await new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", reject);
		});
		child.unref();
	} finally {
		closeSync(log);
	}
}

async function startDocker(directory: string) {
	try {
		await startWorker(
			directory,
			"docker-runtime",
			(Date.now() / 1000).toFixed(3),
		);
	} catch {
		warn("Could not start Docker runtime collection.");
	}
}

async function start(profile: RunnerProfile, flags: string[]) {
	const began = performance.now();
	const directory = newDirectory();
	writeJson(join(directory, ".start.json"), { clock: clock(), profile });
	commandFile("GITHUB_ENV", "CI_PERFORMANCE_CAPTURE_DIR", directory);
	if (flags.includes("--test-executions")) {
		commandFile("GITHUB_ENV", "CI_PERFORMANCE_TEST_CAPTURE_DIR", directory);
	}
	await startWorker(directory, "sampler", profile);
	console.log(
		`Started the CI runner sampler in ${((performance.now() - began) / 1000).toFixed(3)}s`,
	);
	if (flags.includes("--docker-runtime")) await startDocker(directory);
}

async function sampleRunner(directory: string, profile: RunnerProfile) {
	const paths = cgroups();
	writeJson(join(directory, metadataSource), metadata(paths, profile));
	const sample = runnerSampler(paths, profile);
	const path = join(directory, samplesSource);
	writeFileSync(path, "");
	let next = performance.now();
	while (existsSync(directory) && !existsSync(join(directory, ".stop"))) {
		appendRow(path, { clock: clock(), ...sample() });
		next += sampleInterval;
		const now = performance.now();
		// Skip missed intervals if a snapshot overruns.
		while (next < now) next += sampleInterval;
		await sleep(next - now);
	}
}

async function runWorker(
	directory: string,
	name: string,
	work: () => Promise<void>,
) {
	try {
		await work();
		if (existsSync(directory))
			writeFileSync(join(directory, `.${name}-stopped`), "");
	} catch (error) {
		if (existsSync(directory))
			writeFileSync(join(directory, `.${name}-failed`), "");
		throw error;
	}
}

async function stopped(directory: string, worker: string, timeout: number) {
	const deadline = performance.now() + timeout;
	while (performance.now() < deadline) {
		if (existsSync(join(directory, `.${worker}-stopped`))) return true;
		if (existsSync(join(directory, `.${worker}-failed`))) break;
		await sleep(50);
	}
	return false;
}

function readClock(value: unknown): Clock {
	const candidate = object(value);
	if (
		typeof candidate.timestamp !== "string" ||
		typeof candidate.monotonic_us !== "number"
	) {
		throw new Error("Missing capture clock");
	}
	return {
		timestamp: candidate.timestamp,
		monotonic_us: candidate.monotonic_us,
	};
}

function readProfile(value: unknown): RunnerProfile {
	if (value === "full" || value === "cpu-memory") return value;
	throw new Error("Expected runner profile full or cpu-memory");
}

function startState(directory: string) {
	try {
		const state = object(
			parseJson(readFileSync(join(directory, ".start.json"), "utf8")),
		);
		return {
			clock: readClock(state.clock),
			profile: readProfile(state.profile),
		};
	} catch {
		return null;
	}
}

async function captureJob(directory: string) {
	try {
		const token = requiredEnv("CAPTURE_GITHUB_TOKEN");
		const api = requiredEnv("GITHUB_API_URL");
		const repository = requiredEnv("GITHUB_REPOSITORY");
		const run = requiredEnv("GITHUB_RUN_ID");
		const attempt = requiredEnv("GITHUB_RUN_ATTEMPT");
		const name = requiredEnv("CAPTURE_JOB_NAME");
		const matches: Record<string, unknown>[] = [];
		for (let page = 1; page <= 10; page++) {
			const response = await fetch(
				`${api}/repos/${repository}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/vnd.github+json",
						Connection: "close",
					},
					signal: AbortSignal.timeout(5000),
				},
			);
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error("GitHub Jobs API request failed");
			}
			const data = object(await response.json());
			if (!Array.isArray(data.jobs) || typeof data.total_count !== "number")
				throw new Error("Invalid GitHub Jobs response");
			matches.push(...data.jobs.map(object).filter((job) => job.name === name));
			if (page * 100 >= data.total_count) break;
		}
		const candidates =
			matches.length > 1
				? matches.filter((job) => job.runner_name === env.RUNNER_NAME)
				: matches;
		if (candidates.length !== 1)
			throw new Error("The current job could not be identified");
		const [job] = candidates;
		const result = {
			observed_at: clock(),
			id: job.id ?? null,
			name: job.name ?? null,
			status: job.status ?? null,
			conclusion: job.conclusion ?? null,
			started_at: job.started_at ?? null,
			completed_at: job.completed_at ?? null,
			steps: job.steps ?? null,
		};
		writeJson(join(directory, jobSource), result);
		return result;
	} catch {
		warn("GitHub job and step timings are unavailable.");
		return null;
	}
}

function extraSources() {
	const sources = new Set<string>();
	for (const name of (env.CAPTURE_SOURCE_FILES ?? "")
		.split(/\s+/)
		.filter(Boolean)) {
		if (/^[a-z0-9][a-z0-9._-]*\.jsonl?$/.test(name) && !reserved.has(name))
			sources.add(name);
		else warn("Skipping an invalid extra source filename.");
	}
	return sources;
}

function copyExtra(data: Buffer, name: string, directory: string) {
	let partial = readdirSync(directory).some(
		(marker) => marker.startsWith(`.${name}.`) && marker.endsWith(".running"),
	);
	const rows = [];
	for (const line of data.toString("utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			JSON.parse(line);
			rows.push(line);
		} catch {
			partial = true;
		}
	}
	if (partial)
		warn(`Keeping available records from incomplete source ${name}.`);
	return {
		data: Buffer.from(rows.length ? `${rows.join("\n")}\n` : ""),
		partial,
	};
}

function runnerSamples(data: Buffer) {
	let start = 0;
	let first: Clock | null = null;
	let last: Clock | null = null;
	let count = 0;
	let valid = true;
	for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
		try {
			last = readClock(
				object(JSON.parse(data.toString("utf8", start, end))).clock,
			);
		} catch {
			valid = false;
			break;
		}
		first ??= last;
		count++;
		start = end + 1;
	}
	return {
		data: data.subarray(0, start),
		partial: !valid || start !== data.length,
		sampling: {
			interval_ms: sampleInterval,
			count,
			first_sample: first,
			last_sample: last,
		},
	};
}

async function finish() {
	const began = performance.now();
	const existing = env.CI_PERFORMANCE_CAPTURE_DIR;
	const directory =
		existing && stat(existing)?.isDirectory() ? existing : newDirectory();
	const start = startState(directory);
	const extra = extraSources();
	writeFileSync(join(directory, ".stop"), "");
	const shouldCollectRuntime = env.CAPTURE_DOCKER_RUNTIME === "true";
	const [runnerStopped, runtimeStopped] = await Promise.all([
		start ? stopped(directory, "sampler", 3000) : false,
		shouldCollectRuntime && existsSync(join(directory, ".docker-runtime.log"))
			? stopped(directory, "docker-runtime", 4000)
			: false,
	]);
	if (!start) warn("The runner sampler did not start.");
	else if (!runnerStopped)
		warn("The runner sampler did not stop cleanly. Keeping available samples.");
	const job = await captureJob(directory);
	const sources: Record<string, SourceStatus> = {
		[metadataSource]: "available",
		[samplesSource]: runnerStopped ? "available" : "partial",
		[jobSource]: job ? (job.completed_at ? "available" : "partial") : "missing",
	};
	for (const name of [...extra].sort()) sources[name] = "available";
	if (env.CAPTURE_TURBO_SUMMARIES === "true") {
		sources[runsSource] = collectSummaries(
			env.GITHUB_WORKSPACE ?? ".",
			join(directory, runsSource),
		);
		sources[cacheSource] = collectCacheSettings(
			directory,
			env.CAPTURE_TURBO_CACHE_OVERRIDE_STEP,
		);
	}
	if (env.CAPTURE_DOCKER_BUILDS === "true") {
		sources[buildsSource] = collectBuilds(
			join(directory, buildsSource),
			start?.clock ?? null,
		);
	}
	const runtime = shouldCollectRuntime
		? runtimeStates(directory, runtimeStopped)
		: {};
	Object.assign(sources, runtime);

	const eligible = env.CAPTURE_TURBO_CACHE_ELIGIBLE;
	const manifest = {
		schema_version: 1,
		repository: env.GITHUB_REPOSITORY ?? null,
		workflow: env.GITHUB_WORKFLOW ?? null,
		workflow_ref: env.GITHUB_WORKFLOW_REF ?? null,
		run_id: env.GITHUB_RUN_ID ?? null,
		run_attempt: env.GITHUB_RUN_ATTEMPT ?? null,
		job: env.GITHUB_JOB ?? null,
		job_id: job?.id ?? null,
		commit_sha: (env.CAPTURE_CHECKOUT_SHA || env.GITHUB_SHA) ?? null,
		event: env.GITHUB_EVENT_NAME ?? null,
		workload_status: env.CAPTURE_WORKLOAD_STATUS ?? null,
		clock_reference: start?.clock ?? clock(),
		runner_profile: start?.profile ?? null,
		sources,
		...(eligible === "true" || eligible === "false"
			? {
					turbo_remote_cache: {
						eligible: eligible === "true",
						setup_outcome: env.CAPTURE_TURBO_CACHE_SETUP_OUTCOME || null,
					},
				}
			: {}),
	};
	let sampling: ReturnType<typeof runnerSamples>["sampling"] | undefined;
	function* entries(): Generator<[string, Buffer]> {
		for (const [name, status] of Object.entries(sources)) {
			if (status === "missing") continue;
			const path = join(directory, name);
			const info = stat(path);
			if (!info?.isFile() || (!info.size && !(name in runtime))) {
				sources[name] = "missing";
				continue;
			}
			let data: Buffer = readFileSync(path);
			if (name === samplesSource) {
				const result = runnerSamples(data);
				sampling = result.sampling;
				data = result.data;
				if (result.partial) sources[name] = "partial";
			} else if (
				name in runtime ||
				(extra.has(name) && name.endsWith(".jsonl"))
			) {
				const result = copyExtra(data, name, directory);
				data = result.data;
				if (result.partial) sources[name] = "partial";
			}
			yield [name, data];
		}
		yield [
			"manifest.json",
			Buffer.from(`${JSON.stringify({ ...manifest, sampling }, null, 2)}\n`),
		];
	}
	const archive = join(directory, "performance-capture.zip");
	writeZip(archive, entries());
	commandFile("GITHUB_OUTPUT", "archive", archive);
	if (sampling?.first_sample && sampling.last_sample) {
		const seconds =
			(sampling.last_sample.monotonic_us - sampling.first_sample.monotonic_us) /
			1_000_000;
		console.log(
			`Recorded ${sampling.count} runner samples over ${seconds.toFixed(3)}s`,
		);
	} else if (runnerStopped) {
		warn("The runner sampler did not record any samples.");
	}
	console.log(
		`Finalized CI performance capture in ${((performance.now() - began) / 1000).toFixed(3)}s (${stat(archive)?.size} bytes)`,
	);
}

const [command, arg, ...rest] = process.argv.slice(2);
const directory = env.CI_PERFORMANCE_CAPTURE_DIR;
switch (command) {
	case "start":
		await start(readProfile(arg), rest);
		break;
	case "sampler":
		await runWorker(arg, command, () =>
			sampleRunner(arg, readProfile(rest[0])),
		);
		break;
	case "docker-runtime":
		await runWorker(arg, command, () => collectRuntime(arg, rest[0]));
		break;
	case "start-docker":
		if (directory) await startDocker(directory);
		break;
	case "turbo-cache":
		if (directory) {
			try {
				recordCacheStep(directory, arg, clock());
			} catch {
				warn("Could not record Turbo cache settings for a workload step.");
			}
		}
		break;
	case "finish":
		await finish();
		break;
	default:
		throw new Error("Unknown CI performance capture command");
}
