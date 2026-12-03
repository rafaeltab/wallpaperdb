import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

it("packages a failed job's manifest and reports sources that never started", () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	try {
		const output = join(directory, "outputs");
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
				CAPTURE_WORKLOAD_STATUS: "failure",
				CI_PERFORMANCE_CAPTURE_DIR: undefined,
				CAPTURE_GITHUB_TOKEN: undefined,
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
				},
			}),
		});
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
		expect(samples[1].clock.monotonic_us).toBeGreaterThan(
			samples[0].clock.monotonic_us,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
