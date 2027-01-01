---
name: fix-flaky-test
description: Diagnose, fix, and prove repairs for tracked flaky tests. Use when repairing a flaky or quarantined test issue, or deciding whether to fix, quarantine, or abandon a flaky-test PR.
---

# Fix a flaky test

Load $testing first.

## Repair

1. **Diagnose before changing code.** Log phase timings or event order so one failure isolates the cause.
   - Model concurrency, lifecycle, cache, or ordering races in TLA+ with TLC. Check each counterexample against logs.
   - Skip modelling for single-threaded timeouts once timings isolate the slow step.
2. **Reproduce under matching stress.** Run in $boat with `BOAT_TYPE=small`. Use `default` only on OOM. Alternate `before` and `after` on the same sandbox.
   - If `BURNERS` does not reproduce it, match the stress to the cause:
     - Cgroup CPU quotas (`systemd-run --scope -p CPUQuota=...` or container `cpu.max`) for event-loop yields and single-dependency races.
     - Docker container or network churn for `ERR_NETWORK_CHANGED` and browser-loader failures.
     - Competing containers or memory pressure for slow container startup and memory faults.
3. **Fix in preference order.**
   1. Wait on an observable state or signal.
   2. Control time with fake timers or `TestClock` instead of wall-clock deadlines.
   3. Cut wasted work in the test (fewer imports, sync fixtures, or split unrelated flows).
   4. Fix slow or buggy production code. Propose behavioral or cross-service changes before a long proof. Track affected sibling services in a follow-up issue instead of widening the PR.
   5. Raise a timeout only after timings rule out options 1–4 and the user agrees.
4. **Abandon partial fixes.** If a fix without longer limits still flakes, do not merge a PR that leaves the test quarantined. Close the PR, keep the branch, and post the findings on the issue.
5. **Report proof in the PR.** Put the cause, load recipe, sandbox size, and before/after counts in the PR evidence.

## Quarantine

- Label the tracking issue `flaky`.
- Inline quarantine options (`{ ...base, tags: [...base.tags, 'status/flaky', 'status/quarantined'] }`) with `// Quarantined: <issue URL>`. Don't add or import shared `quarantined*` helpers. Removing their last caller breaks parallel PRs.
- `apps/web-e2e` does not filter `@status/quarantined` out of `test:e2e`. Fix journey flakes directly unless you wire that filter first.
