import { execFile, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const capture = fileURLToPath(
	new URL("ci-performance/capture.py", import.meta.url),
);

function readCommandFile(path: string, key: string) {
	const entry = readFileSync(path, "utf8")
		.split("\n")
		.find((line) => line.startsWith(`${key}=`));
	if (!entry) throw new Error(`${key} missing from ${path}`);
	return entry.slice(key.length + 1);
}

function readArchive(path: string) {
	const contents = spawnSync(
		"python3",
		[
			"-c",
			`import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    print(json.dumps({
        name: [json.loads(row) for row in archive.read(name).splitlines()]
            if name.endswith(".jsonl") else json.loads(archive.read(name))
        for name in archive.namelist()
    }))`,
			path,
		],
		{ encoding: "utf8", timeout: 5000 },
	);
	expect(contents.status, contents.stderr).toBe(0);
	return JSON.parse(contents.stdout);
}

async function finishWithJobApi(
	directory: string,
	reply: (response: ServerResponse) => void,
	env: NodeJS.ProcessEnv = {},
) {
	const server = createServer((request, response) => {
		if (
			request.url !==
				"/repos/owner/repo/actions/runs/12345/attempts/2/jobs?per_page=100&page=1" ||
			request.headers.authorization !== "Bearer fixture-token"
		) {
			response.writeHead(404).end();
			return;
		}
		reply(response);
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Missing test API port");
		const output = join(directory, "outputs");
		const result = await promisify(execFile)(
			"python3",
			["-B", capture, "finish"],
			{
				timeout: 5000,
				env: {
					...process.env,
					RUNNER_TEMP: directory,
					GITHUB_OUTPUT: output,
					GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
					GITHUB_REPOSITORY: "owner/repo",
					GITHUB_WORKSPACE: directory,
					GITHUB_RUN_ID: "12345",
					GITHUB_RUN_ATTEMPT: "2",
					CAPTURE_JOB_NAME: "CI job",
					CAPTURE_GITHUB_TOKEN: "fixture-token",
					CAPTURE_SOURCE_FILES: undefined,
					CAPTURE_TURBO_SUMMARIES: undefined,
					CAPTURE_TURBO_CACHE_OVERRIDE_STEP: undefined,
					CI_PERFORMANCE_CAPTURE_DIR: undefined,
					no_proxy: "127.0.0.1",
					...env,
				},
			},
		);
		return {
			files: readArchive(readCommandFile(output, "archive")),
			stdout: result.stdout,
		};
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

it("keeps complete Turbo summaries and reports an interrupted summary after a failed workload", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	const summary = {
		id: "turbo-run",
		execution: {
			startTime: 1796317203000,
			endTime: 1796317206000,
			exitCode: 1,
		},
		tasks: [
			{
				taskId: "@wallpaperdb/asset#build",
				cache: { status: "HIT", source: "LOCAL", timeSaved: 400 },
				execution: { startTime: 1796317203100, endTime: 1796317203101 },
			},
			{
				taskId: "@wallpaperdb/asset#test:unit",
				cache: { status: "MISS" },
				execution: {
					startTime: 1796317203200,
					endTime: 1796317206000,
					exitCode: 1,
				},
			},
		],
	};
	try {
		const runs = join(directory, ".turbo", "runs");
		mkdirSync(runs, { recursive: true });
		writeFileSync(join(runs, "turbo-run.json"), JSON.stringify(summary));
		writeFileSync(join(runs, "interrupted.json"), '{"tasks": [');
		writeFileSync(
			join(runs, "non-finite.json"),
			'{"id":"non-finite","tasks":[],"execution":{"startTime":NaN}}',
		);
		writeFileSync(
			join(runs, "too-deep.json"),
			`{"tasks":${"[".repeat(10_000)}0${"]".repeat(10_000)}}`,
		);
		const { files, stdout } = await finishWithJobApi(
			directory,
			(response) => response.writeHead(404).end(),
			{
				GITHUB_WORKSPACE: directory,
				CAPTURE_TURBO_SUMMARIES: "true",
				CAPTURE_WORKLOAD_STATUS: "failure",
			},
		);
		expect(stdout).toContain("Could not read a Turbo run summary");
		expect(files["manifest.json"]).toMatchObject({
			workload_status: "failure",
			sources: { "turbo-runs.json": "partial" },
		});
		expect(files["turbo-runs.json"]).toEqual({ runs: [summary] });
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("records local-only E2E test cache settings even when remote caching is configured for the job", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	const token = "test-token-must-stay-out-of-the-archive";
	const team = "test-team-must-stay-out-of-the-archive";
	const cacheEnv = {
		TURBO_CACHE: "local:rw,remote:r",
		TURBO_FORCE: undefined,
		TURBO_REMOTE_ONLY: undefined,
		TURBO_REMOTE_CACHE_READ_ONLY: undefined,
		TURBO_TEAMID: undefined,
	};
	try {
		const result = spawnSync(
			"python3",
			["-B", capture, "turbo-cache", "Run E2E tests"],
			{
				encoding: "utf8",
				timeout: 5000,
				env: {
					...process.env,
					...cacheEnv,
					CI_PERFORMANCE_CAPTURE_DIR: directory,
					TURBO_TOKEN: "",
					TURBO_TEAM: "",
				},
			},
		);
		expect(result.status, result.stderr).toBe(0);
		const { files } = await finishWithJobApi(
			directory,
			(response) => response.writeHead(404).end(),
			{
				...cacheEnv,
				CI_PERFORMANCE_CAPTURE_DIR: directory,
				CAPTURE_TURBO_SUMMARIES: "true",
				CAPTURE_TURBO_CACHE_OVERRIDE_STEP: "Run E2E tests",
				CAPTURE_TURBO_CACHE_ELIGIBLE: "true",
				CAPTURE_TURBO_CACHE_SETUP_OUTCOME: "success",
				TURBO_TOKEN: token,
				TURBO_TEAM: team,
			},
		);
		expect(files["manifest.json"]).toMatchObject({
			sources: {
				"turbo-cache.json": "available",
				"turbo-runs.json": "missing",
			},
			turbo_remote_cache: { eligible: true, setup_outcome: "success" },
		});
		expect(files["turbo-cache.json"]).toMatchObject({
			job: {
				local: "rw",
				remote: "r",
				credentials_configured: true,
			},
			step_overrides: [
				{
					step: "Run E2E tests",
					clock: { timestamp: expect.stringMatching(/Z$/) },
					local: "rw",
					remote: "",
					credentials_configured: false,
				},
			],
		});
		expect(JSON.stringify(files)).not.toContain(token);
		expect(JSON.stringify(files)).not.toContain(team);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("marks Turbo cache data partial when the E2E test step has no recorded snapshot", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	try {
		const { files, stdout } = await finishWithJobApi(
			directory,
			(response) => response.writeHead(404).end(),
			{
				CI_PERFORMANCE_CAPTURE_DIR: directory,
				CAPTURE_TURBO_SUMMARIES: "true",
				CAPTURE_TURBO_CACHE_OVERRIDE_STEP: "Run E2E tests",
			},
		);
		expect(stdout).toContain("The Turbo cache step snapshot is unavailable");
		expect(files["manifest.json"].sources["turbo-cache.json"]).toBe("partial");
		expect(files["turbo-cache.json"]).toMatchObject({
			job: expect.any(Object),
			step_overrides: [],
			missing_step_overrides: ["Run E2E tests"],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("reports unknown cache modes for overlapping Turbo cache settings", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	try {
		const { files } = await finishWithJobApi(
			directory,
			(response) => response.writeHead(404).end(),
			{
				CAPTURE_TURBO_SUMMARIES: "true",
				TURBO_CACHE: "local:rw,remote:rw",
				TURBO_REMOTE_CACHE_READ_ONLY: "true",
			},
		);
		expect(files["turbo-cache.json"].job).toMatchObject({
			local: null,
			remote: null,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("packages a failed job's available sources and reports those that never started", () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	const producerData = { events: [{ name: "workload started" }] };
	try {
		const output = join(directory, "outputs");
		writeFileSync(join(directory, "start.json"), JSON.stringify(producerData));
		const result = spawnSync("python3", ["-B", capture, "finish"], {
			encoding: "utf8",
			timeout: 5000,
			env: {
				...process.env,
				RUNNER_TEMP: directory,
				GITHUB_OUTPUT: output,
				GITHUB_RUN_ID: "12345",
				GITHUB_RUN_ATTEMPT: "2",
				GITHUB_JOB: "ci",
				GITHUB_SHA: "94e2614fa706b26666be0ee917a0318c586fe6b6",
				CAPTURE_CHECKOUT_SHA: "",
				CAPTURE_WORKLOAD_STATUS: "failure",
				CI_PERFORMANCE_CAPTURE_DIR: directory,
				CAPTURE_GITHUB_TOKEN: undefined,
				CAPTURE_SOURCE_FILES: "start.json omitted.json",
				CAPTURE_TURBO_SUMMARIES: undefined,
			},
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("::warning");
		const archive = readCommandFile(output, "archive");
		expect(readArchive(archive)).toEqual({
			"manifest.json": expect.objectContaining({
				run_id: "12345",
				run_attempt: "2",
				job: "ci",
				commit_sha: "94e2614fa706b26666be0ee917a0318c586fe6b6",
				workload_status: "failure",
				clock_reference: expect.objectContaining({
					timestamp: expect.stringMatching(/Z$/),
					monotonic_us: expect.any(Number),
				}),
				sources: {
					"github-job.json": "missing",
					"runner-metadata.json": "missing",
					"runner-samples.jsonl": "missing",
					"start.json": "available",
					"omitted.json": "missing",
				},
			}),
			"start.json": producerData,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("identifies the tested checkout when it differs from the event commit", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	const checkoutSha = "8d88c59b17ab1d9e3cfed1ef2db3786f1803d71c";
	try {
		const { files } = await finishWithJobApi(
			directory,
			(response) => response.writeHead(404).end(),
			{
				GITHUB_SHA: "94e2614fa706b26666be0ee917a0318c586fe6b6",
				CAPTURE_CHECKOUT_SHA: checkoutSha,
			},
		);
		expect(files["manifest.json"].commit_sha).toBe(checkoutSha);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("preserves GitHub step timestamps and marks an in-progress job snapshot partial", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	const step = {
		name: "Build and test",
		number: 3,
		status: "completed",
		conclusion: "failure",
		started_at: "2026-12-03T17:00:03Z",
		completed_at: "2026-12-03T17:00:06Z",
	};
	try {
		const { files } = await finishWithJobApi(
			directory,
			(response) =>
				response.end(
					JSON.stringify({
						total_count: 2,
						jobs: [
							{ id: 100, name: "Other job", status: "completed" },
							{
								id: 422,
								name: "CI job",
								status: "in_progress",
								conclusion: null,
								started_at: "2026-12-03T17:00:00Z",
								completed_at: null,
								steps: [step],
							},
						],
					}),
				),
			{
				CAPTURE_TURBO_CACHE_ELIGIBLE: "false",
				CAPTURE_TURBO_CACHE_SETUP_OUTCOME: "skipped",
			},
		);
		expect(files["manifest.json"]).toMatchObject({
			job_id: 422,
			sources: { "github-job.json": "partial" },
			turbo_remote_cache: { eligible: false, setup_outcome: "skipped" },
		});
		expect(files["github-job.json"]).toMatchObject({
			id: 422,
			started_at: "2026-12-03T17:00:00Z",
			completed_at: null,
			steps: [step],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("keeps collected runner data when the GitHub job response is truncated", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	const metadata = { visible_vcpus: 4, total_memory_kib: 16_000_000 };
	try {
		writeFileSync(
			join(directory, "runner-metadata.json"),
			JSON.stringify(metadata),
		);
		const { files, stdout } = await finishWithJobApi(
			directory,
			(response) =>
				response.writeHead(200, { "Content-Length": 200 }).end('{"jobs": []}'),
			{ CI_PERFORMANCE_CAPTURE_DIR: directory },
		);
		expect(stdout).toContain("GitHub job and step timings are unavailable.");
		expect(files["manifest.json"]).toMatchObject({
			sources: {
				"github-job.json": "missing",
				"runner-metadata.json": "available",
			},
		});
		expect(files["runner-metadata.json"]).toEqual(metadata);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("saves live CPU and memory samples with the actual sampling bounds", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	try {
		const env = {
			...process.env,
			RUNNER_TEMP: directory,
			GITHUB_ENV: join(directory, "env"),
			GITHUB_OUTPUT: join(directory, "outputs"),
			CAPTURE_GITHUB_TOKEN: undefined,
			CAPTURE_SOURCE_FILES: undefined,
			CAPTURE_TURBO_SUMMARIES: undefined,
		};
		const start = spawnSync("python3", ["-B", capture, "start", "full"], {
			encoding: "utf8",
			timeout: 5000,
			env,
		});
		expect(start.status, start.stderr).toBe(0);
		const captureDir = readCommandFile(
			env.GITHUB_ENV,
			"CI_PERFORMANCE_CAPTURE_DIR",
		);
		const samplePath = join(captureDir, "runner-samples.jsonl");
		await expect
			.poll(
				() =>
					existsSync(samplePath) &&
					readFileSync(samplePath, "utf8").split("\n").length >= 3,
				{ timeout: 3500 },
			)
			.toBe(true);
		const finish = spawnSync("python3", ["-B", capture, "finish"], {
			encoding: "utf8",
			timeout: 5000,
			env: { ...env, CI_PERFORMANCE_CAPTURE_DIR: captureDir },
		});
		expect(finish.status, finish.stderr).toBe(0);
		const files = readArchive(readCommandFile(env.GITHUB_OUTPUT, "archive"));
		const samples = files["runner-samples.jsonl"];
		expect(files["manifest.json"]).toMatchObject({
			sources: {
				"runner-metadata.json": "available",
				"runner-samples.jsonl": "available",
			},
			sampling: {
				interval_ms: 1000,
				count: samples.length,
				first_sample: samples[0].clock,
				last_sample: samples.at(-1).clock,
			},
		});
		expect(files["runner-metadata.json"]).toMatchObject({
			visible_vcpus: expect.any(Number),
			total_memory_kib: expect.any(Number),
			clock_ticks_per_second: expect.any(Number),
		});
		expect(samples[0]).toMatchObject({
			cpu_ticks: {
				cpu: { idle: expect.any(Number), steal: expect.any(Number) },
			},
			memory_kib: {
				MemAvailable: expect.any(Number),
				SwapTotal: expect.any(Number),
			},
			processes: expect.arrayContaining([
				expect.objectContaining({
					pid: process.pid,
					start_ticks: expect.any(Number),
					user_ticks: expect.any(Number),
					rss_bytes: expect.any(Number),
				}),
			]),
			runnable_processes: expect.any(Number),
			disk: expect.any(Array),
		});
		expect(
			samples[1].clock.monotonic_us - samples[0].clock.monotonic_us,
		).toBeGreaterThanOrEqual(900_000);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
