import { execFile, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { serviceCompositionTests, functionalDetailTests } from "./test-tags.ts";

const capture = fileURLToPath(
	new URL("ci-performance/capture.ts", import.meta.url),
);

function readCommandFile(path: string, key: string) {
	const entry = readFileSync(path, "utf8")
		.split("\n")
		.find((line) => line.startsWith(`${key}=`));
	if (!entry) throw new Error(`${key} missing from ${path}`);
	return entry.slice(key.length + 1);
}

function readArchive(path: string) {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-zip-"));
	try {
		const args = ["-q", path, "-d", directory];
		let result = spawnSync("unzip", args, { encoding: "utf8", timeout: 5000 });
		if (
			result.error &&
			"code" in result.error &&
			result.error.code === "ENOENT"
		) {
			result = spawnSync("busybox", ["unzip", ...args], {
				encoding: "utf8",
				timeout: 5000,
			});
		}
		expect(result.status, result.stderr).toBe(0);
		return Object.fromEntries(
			readdirSync(directory).map((name) => {
				const content = readFileSync(join(directory, name), "utf8");
				return [
					name,
					name.endsWith(".jsonl")
						? content
								.split("\n")
								.filter((line) => line.trim())
								.map((line) => JSON.parse(line))
						: JSON.parse(content),
				];
			}),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function runVitestFixture(directory: string, tests: string) {
	const workspace = fileURLToPath(new URL("../", import.meta.url));
	const testDirectory = join(directory, "scripts");
	const vitest = fileURLToPath(
		new URL("./vitest.mjs", import.meta.resolve("vitest/package.json")),
	);
	mkdirSync(testDirectory, { recursive: true });
	writeFileSync(
		join(testDirectory, "example.test.ts"),
		// Module tags classify fixture tests for the shared glossary tag policy.
		// Split the marker so Vitest does not apply these tags to this file.
		`${["scope/detail", "boundary/unit"].map((tag) => `// @${"module-tag"} ${tag}`).join("\n")}
import { expect, test } from ${JSON.stringify(import.meta.resolve("vitest"))};
${tests}`,
	);
	return spawnSync(
		process.execPath,
		[
			vitest,
			"run",
			"--config",
			join(workspace, "vitest.config.ts"),
			"--root",
			directory,
			"--coverage.enabled=false",
			"scripts/example.test.ts",
		],
		{
			cwd: workspace,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				CI_PERFORMANCE_TEST_CAPTURE_DIR: directory,
				GITHUB_STEP_SUMMARY: join(directory, "github-step-summary.md"),
			},
		},
	);
}

it(
	"keeps normal Vitest output and records the tests that actually ran",
	serviceCompositionTests,
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ci-test-executions-"));
		try {
			const started = Date.now();
			const result = runVitestFixture(
				directory,
				`
test("passes", () => expect(true).toBe(true));
let attempts = 0;
test("retries", { retry: 1 }, () => expect(++attempts).toBe(2));
test("fails", () => expect(false).toBe(true));
test.skip("never ran", () => {});
`,
			);
			expect(result.status, result.stderr).toBe(1);
			expect(result.stdout).toMatch(/1 failed/);
			const { files } = await finishTestFixture(directory);
			expect(files["manifest.json"].sources["vitest-tests.jsonl"]).toBe(
				"available",
			);
			const events = files["vitest-tests.jsonl"];
			expect(events).toMatchObject([
				{ title: "passes", outcome: "passed", retry_count: 0 },
				{ title: "retries", outcome: "passed", retry_count: 1 },
				{ title: "fails", outcome: "failed", retry_count: 0 },
			]);
			for (const event of events) {
				expect(event.file).toBe("scripts/example.test.ts");
				expect(event.worker).toBeGreaterThan(0);
				expect(event.duration_ms).toBeGreaterThan(0);
				expect(event.start_ms).toBeGreaterThanOrEqual(started);
				expect(event.start_ms + event.duration_ms).toBeLessThanOrEqual(
					Date.now(),
				);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it.each([
	{
		scenario: "a worker crashes",
		fixture:
			'test("crashes the worker", () => process.kill(process.pid, "SIGKILL"));',
		error: /worker.*exited/i,
	},
	{
		scenario: "a module fails to load",
		fixture: 'throw new Error("failed during module import");',
		error: /failed during module import/,
	},
])(
	"keeps earlier Vitest rows when $scenario in a later invocation",
	serviceCompositionTests,
	async ({ fixture, error }) => {
		const directory = mkdtempSync(join(tmpdir(), "ci-test-executions-"));
		try {
			const completed = runVitestFixture(
				directory,
				'test("passes before a worker crash", () => expect(true).toBe(true));',
			);
			expect(completed.status, completed.stderr).toBe(0);
			const failed = runVitestFixture(directory, fixture);
			expect(failed.status, failed.stderr).toBe(1);
			expect(failed.stderr).toMatch(error);
			const { files } = await finishTestFixture(directory);
			expect(files["manifest.json"].sources["vitest-tests.jsonl"]).toBe(
				"partial",
			);
			expect(files["vitest-tests.jsonl"]).toMatchObject([
				{ title: "passes before a worker crash", outcome: "passed" },
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

function finishTestFixture(directory: string) {
	return finishWithJobApi(
		directory,
		(response) => response.writeHead(404).end(),
		{
			CI_PERFORMANCE_CAPTURE_DIR: directory,
			CAPTURE_SOURCE_FILES: "vitest-tests.jsonl",
			CAPTURE_WORKLOAD_STATUS: "failure",
		},
	);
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
			process.execPath,
			[capture, "finish"],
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
					CAPTURE_DOCKER_BUILDS: undefined,
					CAPTURE_DOCKER_RUNTIME: undefined,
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

it(
	"archives Docker build and layer timings even when a build fails",
	serviceCompositionTests,
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
		const started = "2026-12-03T17:00:04.100Z";
		const completed = "2026-12-03T17:00:04.300Z";
		const old = {
			ref: "default/default/old-build",
			created_at: "2026-12-03T16:59:59Z",
			status: "Completed",
		};
		const success = {
			ref: "default/default/asset-build",
			name: "apps/asset/Dockerfile.dev (testing)",
			created_at: "2026-12-03T17:00:04Z",
			completed_at: "2026-12-03T17:00:05Z",
			status: "Completed",
			total_steps: 2,
			completed_steps: 2,
			cached_steps: 1,
		};
		const failure = {
			ref: "default/default/web-build",
			name: "apps/web/Dockerfile.dev (testing)",
			created_at: "2026-12-03T17:00:05Z",
			completed_at: "2026-12-03T17:00:06Z",
			status: "Error",
			total_steps: 2,
			completed_steps: 1,
			cached_steps: 0,
		};
		try {
			writeFileSync(
				join(directory, ".start.json"),
				JSON.stringify({
					clock: { timestamp: "2026-12-03T17:00:00.001Z", monotonic_us: 123 },
					profile: "full",
				}),
			);
			writeFileSync(join(directory, ".sampler-stopped"), "");
			writeFileSync(
				join(directory, "history"),
				[old, success, failure]
					.map((record) => JSON.stringify(record))
					.join("\n"),
			);
			writeFileSync(
				join(directory, "asset-build"),
				[
					{
						vertexes: [
							{ digest: "sha256:cached", name: "COPY package.json .", started },
							{
								digest: "sha256:executed",
								name: "RUN pnpm install",
								started,
								completed,
							},
						],
					},
					{
						vertexes: [{ digest: "sha256:cached", completed, cached: true }],
						logs: [{ data: "build output should not be archived" }],
					},
				]
					.map((event) => JSON.stringify(event))
					.join("\n"),
			);
			writeFileSync(
				join(directory, "web-build"),
				JSON.stringify({
					vertexes: [
						{
							digest: "sha256:failed",
							name: "RUN exit 9",
							started: "2026-12-03T17:00:05.001Z",
							completed: "2026-12-03T17:00:05.005Z",
							error: "process failed with secret-bearing error details",
						},
					],
				}),
			);
			writeFileSync(
				join(directory, "docker"),
				`#!/bin/sh
case "$3" in
  ls) cat "$DOCKER_FIXTURE/history" ;;
  logs)
    for arg in "$@"; do ref=$arg; done
    cat "$DOCKER_FIXTURE/$ref" >&2
    [ "$ref" != web-build ] || exit 1
    ;;
  *) exit 2 ;;
esac
`,
				{ mode: 0o755 },
			);
			const { files } = await finishWithJobApi(
				directory,
				(response) => response.writeHead(404).end(),
				{
					CI_PERFORMANCE_CAPTURE_DIR: directory,
					CAPTURE_DOCKER_BUILDS: "true",
					CAPTURE_WORKLOAD_STATUS: "failure",
					DOCKER_FIXTURE: directory,
					PATH: `${directory}:${process.env.PATH}`,
				},
			);
			expect(files["manifest.json"]).toMatchObject({
				workload_status: "failure",
				sources: { "docker-builds.json": "partial" },
			});
			expect(files["docker-builds.json"].builds).toEqual([
				{
					...success,
					vertices: [
						{
							digest: "sha256:cached",
							name: "COPY package.json .",
							started_at: started,
							completed_at: completed,
							cached: true,
							failed: false,
						},
						{
							digest: "sha256:executed",
							name: "RUN pnpm install",
							started_at: started,
							completed_at: completed,
							cached: false,
							failed: false,
						},
					],
					vertices_status: "available",
				},
				{
					...failure,
					vertices: [
						{
							digest: "sha256:failed",
							name: "RUN exit 9",
							started_at: "2026-12-03T17:00:05.001Z",
							completed_at: "2026-12-03T17:00:05.005Z",
							cached: null,
							failed: true,
						},
					],
					vertices_status: "partial",
				},
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it(
	"keeps runner data when the Docker builder has no available history",
	serviceCompositionTests,
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
		const metadata = { visible_vcpus: 4 };
		try {
			writeFileSync(
				join(directory, ".start.json"),
				JSON.stringify({
					clock: { timestamp: "2026-12-03T17:00:00Z", monotonic_us: 123 },
					profile: "full",
				}),
			);
			writeFileSync(join(directory, ".sampler-stopped"), "");
			writeFileSync(
				join(directory, "runner-metadata.json"),
				JSON.stringify(metadata),
			);
			writeFileSync(join(directory, "docker"), "#!/bin/sh\nexit 1\n", {
				mode: 0o755,
			});
			const { files, stdout } = await finishWithJobApi(
				directory,
				(response) => response.writeHead(404).end(),
				{
					CI_PERFORMANCE_CAPTURE_DIR: directory,
					CAPTURE_DOCKER_BUILDS: "true",
					PATH: `${directory}:${process.env.PATH}`,
				},
			);
			expect(stdout).toContain("No Docker build history was available");
			expect(files["manifest.json"].sources["docker-builds.json"]).toBe(
				"missing",
			);
			expect(files["docker-builds.json"]).toBeUndefined();
			expect(files["runner-metadata.json"]).toEqual(metadata);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it(
	"keeps complete Turbo summaries and reports an interrupted summary after a failed workload",
	serviceCompositionTests,
	async () => {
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
	},
);

it(
	"records local-only E2E test cache settings even when remote caching is configured for the job",
	serviceCompositionTests,
	async () => {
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
				process.execPath,
				[capture, "turbo-cache", "Run E2E tests"],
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
	},
);

it(
	"marks Turbo cache data partial when the E2E test step has no recorded snapshot",
	serviceCompositionTests,
	async () => {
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
			expect(files["manifest.json"].sources["turbo-cache.json"]).toBe(
				"partial",
			);
			expect(files["turbo-cache.json"]).toMatchObject({
				job: expect.any(Object),
				step_overrides: [],
				missing_step_overrides: ["Run E2E tests"],
			});
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it(
	"reports unknown cache modes for overlapping Turbo cache settings",
	serviceCompositionTests,
	async () => {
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
	},
);

it(
	"packages a failed job's available sources and reports those that never started",
	serviceCompositionTests,
	() => {
		const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
		const producerData = { events: [{ name: "workload started" }] };
		try {
			const output = join(directory, "outputs");
			writeFileSync(
				join(directory, "start.json"),
				JSON.stringify(producerData),
			);
			const result = spawnSync(process.execPath, [capture, "finish"], {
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
					CAPTURE_DOCKER_BUILDS: undefined,
					CAPTURE_DOCKER_RUNTIME: undefined,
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
	},
);

it(
	"keeps complete test executions when a reporter is interrupted",
	serviceCompositionTests,
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ci-test-executions-"));
		const event = {
			run_id: "fixture",
			title: "completed before interruption",
			start_ms: 1780000000000,
			duration_ms: 12,
			outcome: "passed",
		};
		try {
			writeFileSync(
				join(directory, "vitest-tests.jsonl"),
				`${JSON.stringify(event)}\n{"run_id":`,
			);
			writeFileSync(join(directory, ".vitest-tests.jsonl.fixture.running"), "");
			const laterRun = runVitestFixture(
				directory,
				'test("runs after the interrupted reporter", () => expect(true).toBe(true));',
			);
			expect(laterRun.status, laterRun.stderr).toBe(0);
			const { files } = await finishWithJobApi(
				directory,
				(response) => response.writeHead(404).end(),
				{
					CI_PERFORMANCE_CAPTURE_DIR: directory,
					CAPTURE_SOURCE_FILES: "vitest-tests.jsonl playwright-tests.jsonl",
					CAPTURE_WORKLOAD_STATUS: "failure",
				},
			);
			expect(files["manifest.json"]).toMatchObject({
				workload_status: "failure",
				sources: {
					"vitest-tests.jsonl": "partial",
					"playwright-tests.jsonl": "missing",
				},
			});
			expect(files["vitest-tests.jsonl"]).toMatchObject([
				event,
				{ title: "runs after the interrupted reporter", outcome: "passed" },
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it(
	"identifies the tested checkout when it differs from the event commit",
	serviceCompositionTests,
	async () => {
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
	},
);

it(
	"preserves GitHub step timestamps and marks an in-progress job snapshot partial",
	serviceCompositionTests,
	async () => {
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
	},
);

it(
	"keeps collected runner data when the GitHub job response is truncated",
	serviceCompositionTests,
	async () => {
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
					response
						.writeHead(200, { "Content-Length": 200 })
						.end('{"jobs": []}'),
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
	},
);

async function startDockerFixture(directory: string, socket: string) {
	const envFile = join(directory, "env");
	await promisify(execFile)(
		process.execPath,
		[capture, "start", "full", "--docker-runtime"],
		{
			timeout: 5000,
			env: {
				...process.env,
				RUNNER_TEMP: directory,
				GITHUB_ENV: envFile,
				DOCKER_HOST: `unix://${socket}`,
				DOCKER_CONTEXT: undefined,
			},
		},
	);
	return readCommandFile(envFile, "CI_PERFORMANCE_CAPTURE_DIR");
}

it.each([
	{ daemon: "idle", reachable: true },
	{ daemon: "unavailable", reachable: false },
])(
	"distinguishes an $daemon Docker Engine without losing runner data",
	serviceCompositionTests,
	async ({ reachable }) => {
		const directory = mkdtempSync(join(tmpdir(), "ci-docker-runtime-"));
		const socket = join(directory, "engine.sock");
		let listed = false;
		const engine = createServer((request, response) => {
			const path = request.url?.replace(/^\/v[\d.]+/, "");
			response.setHeader("Content-Type", "application/json");
			if (path?.startsWith("/events?")) {
				response.flushHeaders();
			} else if (path === "/containers/json") {
				listed = true;
				response.end("[]");
			} else {
				response.writeHead(404).end();
			}
		});
		try {
			if (reachable) {
				await new Promise<void>((resolve, reject) => {
					engine.once("error", reject);
					engine.listen(socket, resolve);
				});
			}
			const captureDir = await startDockerFixture(directory, socket);
			await expect
				.poll(
					() => {
						const samples = join(captureDir, "runner-samples.jsonl");
						return (
							existsSync(samples) &&
							readFileSync(samples, "utf8").endsWith("\n") &&
							(!reachable ||
								(listed && existsSync(join(captureDir, "docker-events.jsonl"))))
						);
					},
					{ timeout: 3500 },
				)
				.toBe(true);
			const { files, stdout } = await finishWithJobApi(
				directory,
				(response) => response.writeHead(404).end(),
				{
					CI_PERFORMANCE_CAPTURE_DIR: captureDir,
					CAPTURE_DOCKER_RUNTIME: "true",
				},
			);
			const status = reachable ? "available" : "missing";
			expect(files["manifest.json"].sources).toMatchObject({
				"runner-metadata.json": "available",
				"runner-samples.jsonl": "available",
				"docker-events.jsonl": status,
				"docker-samples.jsonl": status,
			});
			expect(files["runner-metadata.json"]).toMatchObject({
				visible_vcpus: expect.any(Number),
			});
			expect(files["runner-samples.jsonl"].length).toBeGreaterThan(0);
			const rows = reachable ? [] : undefined;
			expect(files["docker-events.jsonl"]).toEqual(rows);
			expect(files["docker-samples.jsonl"]).toEqual(rows);
			if (!reachable) {
				expect(stdout).toContain(
					"Docker runtime source docker-events.jsonl is missing.",
				);
				expect(stdout).toContain(
					"Docker runtime source docker-samples.jsonl is missing.",
				);
			}
		} finally {
			engine.closeAllConnections();
			engine.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it.each([
	{ stream: "through teardown", interrupted: false },
	{ stream: "after an interruption", interrupted: true },
])(
	"packages Docker lifecycle events and resource samples $stream",
	serviceCompositionTests,
	async ({ interrupted }) => {
		const directory = mkdtempSync(join(tmpdir(), "ci-docker-runtime-"));
		const socket = join(directory, "engine.sock");
		const container = "a".repeat(64);
		const shortLived = "b".repeat(64);
		const eventTime = Math.floor(Date.now() / 1000) * 1000;
		let eventStream: ServerResponse | undefined;
		// Encode raw nanoseconds near a millisecond boundary to catch number rounding.
		const nanos = BigInt(eventTime + 1) * 1_000_000n - 1n;
		const event = (id: string, action: string) => {
			const identity = JSON.stringify({
				Type: "container",
				Action: action,
				Actor: {
					ID: id,
					Attributes: { name: "test-service", private_label: "hidden" },
				},
			});
			return `${identity.slice(0, -1)},"timeNano":${nanos}}\n`;
		};
		const engine = createServer((request, response) => {
			const path = request.url?.replace(/^\/v[\d.]+/, "");
			response.setHeader("Content-Type", "application/json");
			if (path?.startsWith("/events?")) {
				for (const [id, action] of [
					[container, "start"],
					[container, "health_status: healthy"],
					[shortLived, "start"],
					[shortLived, "die"],
					[container, "restart"],
				]) {
					response.write(event(id, action));
				}
				eventStream = response;
				if (interrupted) response.end();
				return;
			}
			if (path === "/containers/json") {
				response.end(JSON.stringify([{ Id: container }]));
				return;
			}
			if (path?.startsWith(`/containers/${container}/stats?`)) {
				response.end(
					JSON.stringify({
						read: new Date().toISOString(),
						cpu_stats: { cpu_usage: { total_usage: 125_000_000 } },
						memory_stats: { usage: 8100, limit: 32768 },
						blkio_stats: {
							io_service_bytes_recursive: [
								{ op: "read", value: 512 },
								{ op: "write", value: 2048 },
							],
						},
						networks: { eth0: { rx_bytes: 420, tx_bytes: 270 } },
					}),
				);
				return;
			}
			response.writeHead(404).end();
		});
		try {
			await new Promise<void>((resolve, reject) => {
				engine.once("error", reject);
				engine.listen(socket, resolve);
			});
			const captureDir = await startDockerFixture(directory, socket);
			await expect
				.poll(
					() => {
						const events = join(captureDir, "docker-events.jsonl");
						const samples = join(captureDir, "docker-samples.jsonl");
						return (
							existsSync(events) &&
							readFileSync(events, "utf8").includes('"restart"') &&
							existsSync(samples) &&
							readFileSync(samples, "utf8").endsWith("\n")
						);
					},
					{ timeout: 3500 },
				)
				.toBe(true);
			if (!interrupted) eventStream?.write(event(container, "stop"));
			const { files } = await finishWithJobApi(
				directory,
				(response) => response.writeHead(404).end(),
				{
					CI_PERFORMANCE_CAPTURE_DIR: captureDir,
					CAPTURE_DOCKER_RUNTIME: "true",
					CAPTURE_WORKLOAD_STATUS: "failure",
				},
			);
			expect(files["manifest.json"]).toMatchObject({
				workload_status: "failure",
				sources: {
					"docker-events.jsonl": interrupted ? "partial" : "available",
					"docker-samples.jsonl": "available",
					"runner-samples.jsonl": "available",
				},
			});
			const events = files["docker-events.jsonl"];
			expect(events.map((event: { action: string }) => event.action)).toEqual([
				"start",
				"health_status: healthy",
				"start",
				"die",
				"restart",
				...(interrupted ? [] : ["stop"]),
			]);
			expect(events[3]).toMatchObject({
				container_id: shortLived,
				timestamp_ms: eventTime,
				name: "test-service",
			});
			expect(JSON.stringify(events)).not.toContain("private_label");
			expect(files["docker-samples.jsonl"][0]).toMatchObject({
				container_id: container,
				clock: {
					timestamp: expect.any(String),
					monotonic_us: expect.any(Number),
				},
				cpu_usage_ns: 125_000_000,
				memory_usage_bytes: 8100,
				memory_limit_bytes: 32768,
				block_read_bytes: 512,
				block_write_bytes: 2048,
				network_rx_bytes: 420,
				network_tx_bytes: 270,
			});
		} finally {
			engine.closeAllConnections();
			engine.close();
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

it(
	"saves live CPU and memory samples with the actual sampling bounds",
	serviceCompositionTests,
	async () => {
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
				CAPTURE_DOCKER_BUILDS: undefined,
				CAPTURE_DOCKER_RUNTIME: undefined,
			};
			const start = spawnSync(process.execPath, [capture, "start", "full"], {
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
			const finish = spawnSync(process.execPath, [capture, "finish"], {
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
	},
);

it(
	"starts capture with the pinned Node runtime before installing dependencies",
	functionalDetailTests,
	() => {
		for (const [workflow, expectedJobs] of [
			["ci", 1],
			["e2e", 2],
			["mutation", 1],
		] as const) {
			const source = readFileSync(
				new URL(`../.github/workflows/${workflow}.yml`, import.meta.url),
				"utf8",
			);
			const jobs = source
				.split(/^ {2}(?=[\w-]+:\n)/m)
				.filter((job) =>
					job.includes("uses: ./.github/actions/start-ci-performance"),
				);
			expect(jobs).toHaveLength(expectedJobs);
			for (const job of jobs) {
				expect(job).toMatch(/uses: jdx\/mise-action@/);
				expect(job).toMatch(/run: make install/);
				expect(job.indexOf("uses: jdx/mise-action@")).toBeLessThan(
					job.indexOf("uses: ./.github/actions/start-ci-performance"),
				);
				expect(
					job.indexOf("uses: ./.github/actions/start-ci-performance"),
				).toBeLessThan(job.indexOf("run: make install"));
			}
		}
	},
);

it(
	"keeps the Mutation profile to CPU and memory",
	serviceCompositionTests,
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
		try {
			const envFile = join(directory, "env");
			const result = spawnSync(
				process.execPath,
				[capture, "start", "cpu-memory"],
				{
					encoding: "utf8",
					timeout: 5000,
					env: { ...process.env, RUNNER_TEMP: directory, GITHUB_ENV: envFile },
				},
			);
			expect(result.status, result.stderr).toBe(0);
			const captureDir = readCommandFile(envFile, "CI_PERFORMANCE_CAPTURE_DIR");
			const samples = join(captureDir, "runner-samples.jsonl");
			await expect
				.poll(
					() =>
						existsSync(samples) && readFileSync(samples, "utf8").endsWith("\n"),
					{ timeout: 3500 },
				)
				.toBe(true);
			const { files } = await finishWithJobApi(
				directory,
				(response) => response.writeHead(404).end(),
				{ CI_PERFORMANCE_CAPTURE_DIR: captureDir },
			);
			expect(files["manifest.json"]).toMatchObject({
				runner_profile: "cpu-memory",
				sources: { "runner-samples.jsonl": "available" },
			});
			expect(Object.keys(files["runner-samples.jsonl"][0]).sort()).toEqual([
				"clock",
				"cpu_ticks",
				"memory_kib",
				"runnable_processes",
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
