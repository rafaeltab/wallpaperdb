# CI performance capture

In GitHub Actions, choose **Run workflow** in [CI](../.github/workflows/ci.yml) and enable **Capture CI runner resources and step timings**. To capture a PR workload, set `CI_PERFORMANCE_CAPTURE` to `'true'` in that PR's CI workflow. Download the `ci-performance-<job>-<attempt>` artifact and open the `performance-capture.zip` inside it.

- `manifest.json` identifies the job attempt, its workload result, the clock reference, the sample bounds, and source availability. CI also records remote Turbo cache eligibility and the setup step's outcome.
- `github-job.json` is a GitHub Jobs API snapshot taken during finalization. It can include checkout timings from before sampling started. The job and any unfinished steps have no completion timestamp yet. The workflow run shows the final timings, including upload and post-job cleanup.
- `runner-metadata.json` records the Linux runner's visible hardware, CPU affinity, and visible cgroup limits. Reported CPU MHz is a snapshot from the guest. The process CPU counters use ticks and process RSS uses bytes.
- `runner-samples.jsonl` contains one snapshot per second when the runner can keep up. Compare cumulative counters across samples and match processes by PID and start ticks. Linux's user and nice CPU counters already include their respective guest time. Match events from other sources by UTC timestamp and use the monotonic clock for elapsed runner time.

Workflows call the [start action](../.github/actions/start-ci-performance/action.yml) after checkout and the [finish action](../.github/actions/finish-ci-performance/action.yml) with `always()` after the workload. Grant `actions: read` for job timings and pass the job's display name. If the checkout can differ from the event commit, pass the checkout step's `commit` output as `checkout-sha`.

Additional collectors write JSON or JSONL files under `CI_PERFORMANCE_CAPTURE_DIR` and declare their basenames in the finish action's `source-files` input. Use distinct basenames for collector files. The [capture script](../scripts/ci-performance/capture.py) reserves the four filenames listed above and uses dot-prefixed filenames for its lifecycle state.
