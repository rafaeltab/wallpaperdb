# CI performance capture

## Capture a run

1. In GitHub Actions, choose **Run workflow** in [CI](../.github/workflows/ci.yml) or [E2E Tests](../.github/workflows/e2e.yml) and enable the performance capture checkbox. For a PR workload, set `CI_PERFORMANCE_CAPTURE` to `'true'` in that PR's workflow instead.
2. Download the `ci-performance-<job>-<attempt>` artifact.
3. Open the `performance-capture.zip` inside it.

## Read a capture

Check `manifest.json` first. It marks each source as available, partial, or missing.

Timestamps are UTC epoch milliseconds unless a file says otherwise. Match events across files by timestamp.

- `github-job.json` is taken before the job finishes. Unfinished steps have no completion time, and early steps can predate sampling. Use the workflow run page for final timings.
- `runner-samples.jsonl` holds about one sample per second. Counters are cumulative, so compare deltas. Match processes by PID and start ticks. Linux user and nice CPU already include guest time.
- `turbo-runs.json` holds Turbo's run summaries. Check `cache.status` before reading a task's timing: a `HIT` is a cache restore, not an execution.
- `turbo-cache.json` records the cache settings for the job and for each E2E test step. Use task cache outcomes, not these settings, as evidence of a cache hit.
- `vitest-tests.jsonl` and `playwright-tests.jsonl` hold one row per test. Vitest reports the final outcome per test. Playwright reports each attempt. A Turbo cache hit replays test output in the log but produces no rows.
- `docker-events.jsonl` and `docker-samples.jsonl` hold container lifecycle events and samples about every five seconds. Match them by container ID. Counters reset when a container restarts. A container can start and exit between samples.
- `docker-builds.json` holds BuildKit build records. Check `vertices_status` for missing vertex data.

## Add capture to a job

1. Call the [start action](../.github/actions/start-ci-performance/action.yml) after checkout and mise tool installation.
2. Call the [finish action](../.github/actions/finish-ci-performance/action.yml) with `always()` after the workload. Pass the job's display name as `job-name` and grant `actions: read`. If the checkout can differ from the event commit, pass the checkout step's `commit` output as `checkout-sha`.
3. Enable the sources the job needs. Each action's inputs say which action takes them.
   - `turbo-summaries` for Turbo run summaries.
   - `test-executions` for test rows. Also list the test file, such as `vitest-tests.jsonl`, in `source-files`.
   - `docker-runtime` for container events and samples.
   - `docker-builds` for jobs that build images with a job-local Buildx builder.

A new collector writes a JSON or JSONL file under `CI_PERFORMANCE_CAPTURE_DIR` and lists its basename in `source-files`. Don't reuse a filename above or start one with a dot. The [capture script](../scripts/ci-performance/capture.ts) reserves those.
