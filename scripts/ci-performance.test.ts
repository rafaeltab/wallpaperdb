import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const capture = fileURLToPath(
	new URL("ci-performance/capture.py", import.meta.url),
);

it("packages a failed job's manifest and reports sources that never started", () => {
	const directory = mkdtempSync(join(tmpdir(), "ci-performance-"));
	try {
		const output = join(directory, "outputs");
		const result = spawnSync("python3", [capture, "finish"], {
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
				CAPTURE_DIR: undefined,
				CAPTURE_GITHUB_TOKEN: undefined,
			},
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("::warning");
		const archive = readFileSync(output, "utf8")
			.trim()
			.replace(/^archive=/, "");
		const contents = spawnSync(
			"python3",
			[
				"-c",
				"import json, sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); print(json.dumps({name: json.loads(z.read(name)) for name in z.namelist()}))",
				archive,
			],
			{ encoding: "utf8", timeout: 5000 },
		);
		expect(contents.status, contents.stderr).toBe(0);
		expect(JSON.parse(contents.stdout)).toEqual({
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
