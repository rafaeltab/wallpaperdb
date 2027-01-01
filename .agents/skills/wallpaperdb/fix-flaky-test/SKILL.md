---
name: fix-flaky-test
description: Diagnose, fix, and prove repairs for tracked flaky tests. Use when repairing a flaky or quarantined test issue, or deciding whether to fix, quarantine, or abandon a flaky-test PR.
---

# Fix a flaky test

Load $testing first for the core flaky-test rules, `make test-repeat`, and proof requirements. This skill adds the diagnosis, stress-testing, and decision workflow.

## Repair workflow

1. **Check the test and issue first.** Confirm the test still exists on `origin/main` and read its tracking issue for scope limits, such as a rule against raising timeouts. If the test is gone or no longer fails, stop and report the evidence.
2. **Capture diagnostics before fixing.** Add temporary phase timings or event ordering logs so a single failing run separates candidate causes. Use $diagnosing-bugs to compare passing and failing runs.
   - For concurrency, lifecycle, cache, or ordering races, build a small TLA+ model and check it with TLC so every counterexample maps to a diagnostic check. Keep models and raw logs outside the repository, under `~/.local/state/wallpaperdb-flaky/<issue>-<slug>/`.
   - For single-threaded CPU-budget timeouts, skip formal modelling once phase timings isolate the slow step.
3. **Reproduce under matching stress.** Run the reproduction inside a $boat sandbox (`BOAT_TYPE=small`; use `default` only if the suite runs out of memory on `small`) and alternate `before` and `after` on the same sandbox. Never compare runs from two different sandboxes.
   - Start with `make test-repeat` and `BURNERS` (or `--repeat-each` for journey tests) per $testing.
   - When plain CPU burners do not reproduce the failure, match the stress to the candidate cause:
     - **Tight cgroup CPU quotas** (`systemd-run --scope -p CPUQuota=...`, or container cgroup v2 `cpu.max`) for event-loop yields and single-dependency races.
     - **Docker container or network churn** for `ERR_NETWORK_CHANGED` and browser-loader failures.
     - **Competing containers or memory pressure** for slow container startup and heap or breaker faults.
4. **Fix the root cause using the timeout ladder.** Prefer fixes in this order:
   1. Remove the race by waiting on a real observable state or signal.
   2. Control nondeterministic time (such as `TestClock`) instead of racing wall-clock deadlines.
   3. Remove wasted work in the test (hoist imports, use synchronous fixtures, or split unrelated flows into separate tests).
   4. Fix slow or buggy production code. Propose behavioral changes or cross-service edits before running a long proof. Check sibling tests and services for the same defect. Track additional services in a follow-up issue instead of widening the PR silently.
   5. Raise a timeout only as a last resort, after measuring where every phase spends its time, showing the work is necessary and cannot use a clock or signal, and getting user agreement.
5. **Check defect detection and prove the fix.**
   - If you changed the test or a helper, re-inject the defect it tests and verify the test fails.
   - Prove stability per $testing (`PROVEN` from `make test-repeat BASE=<unfixed>` for Vitest; matched alternating runs with at least 10 baseline failures for journey tests).
   - If a fix without longer limits still leaves the test flaky, or proof hits the two-hour cap in $testing, do not merge a partial PR that leaves the test quarantined. Close the PR, keep the branch as reference, record the measurements on the issue, and leave the test quarantined.
6. **Clean up and publish.**
   - Remove temporary diagnostics, `status/quarantined`, `status/flaky`, the quarantine comment, and any quarantine helper with no remaining callers.
   - Stop every $boat sandbox (`make boat-stop`).
   - Run $publish-pr. Put the cause, diagnostic or model summary, load recipe, sandbox size, and before/after counts in the PR's Evidence section.

## Quarantining a flaky test

When a newly found flake cannot be fixed immediately, open a tracking issue with the `flaky` label and quarantine only that test in a small PR.

- Define the quarantined options inline (`{ ...baseOptions, tags: [...baseOptions.tags, 'status/flaky', 'status/quarantined'] }`) with a `// Quarantined: <issue URL>` comment. Do not add or import shared `quarantined*` helpers, which create silent build breaks when another PR deletes their last caller.
- `apps/web-e2e` does not currently filter `@status/quarantined` out of `test:e2e`. Fix journey flakes directly unless that filter is wired first.
