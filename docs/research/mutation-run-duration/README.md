# Capability-scoped mutation run duration

Research for [#1013](https://github.com/rafaeltab/wallpaperdb/issues/1013), under the
[capability-scoped mutation testing map (#1001)](https://github.com/rafaeltab/wallpaperdb/issues/1001).
It checks the assumption behind [#1011](https://github.com/rafaeltab/wallpaperdb/issues/1011): a full
capability-scoped run of every service fits in about 45 minutes, and a pull request can fetch the target
branch's report from the Turborepo remote cache at the merge base.

Measured on 2026-12-07 at `2b137c0f9` (main), with the harness in [`harness/`](harness/) and the
[research workflow](../../../.github/workflows/mutation-duration-research.yml)
([run 47892423709](https://github.com/rafaeltab/wallpaperdb/actions/runs/47892423709)). Per-run raw numbers
are in [`results.json`](results.json).

## Answer

- **The whole repository does not fit in 45 minutes on one runner.** Measured cold runs on GitHub-hosted
  4-vCPU runners add up to **73 minutes** across all nine services (4,403 s).
- **Factory is the slowest single run: 40.0 minutes measured** (2,400 s, 10,105 mutants). It is 69% of all
  capability mutants. Every other service takes 10 minutes or less.
- **Factory alone is already at the 45-minute limit**, and current test coverage makes that figure look
  better than it is. 46% of Factory's mutants (4,648, mostly in `board`) have no covering test in today's
  unit suites and cost nothing. If capability tests come to cover all of them at Factory's measured rate,
  Factory takes **about 74 minutes (extrapolated)**. On the slowest runner CPU observed, today's Factory
  run alone takes **about 47 minutes (extrapolated)**.
- **Adding workers scales almost linearly with physical cores, not with vCPUs.** A 4-vCPU runner has two
  physical cores. Locally, User took 695 s on 1 core, 365 s on 2, 194 s on 4 and 121 s on 8. On CI,
  1 → 4 workers only roughly halves the time.
- **Fetching the merge base's outputs from the remote cache works in principle.** Turborepo hashes file
  contents and declared environment variables, not commits. 35 of 36 test-task hashes I computed locally
  for a different commit matched the hashes main's CI computed, and main's CI restored those tasks as
  `HIT REMOTE`. Three things limit this, covered below: Vercel expires artifacts after 7 days,
  `test:mutation` is not cacheable today, and the Vercel OIDC policy rejected a run from a non-`main`,
  non-PR workflow.
- **Ways to close the gap:** run one CI job per affected service instead of one serial Turbo job. Then
  shard Factory by capability across two or three runners, which gives about 15–25 minutes each
  (extrapolated). Stryker incremental mode, seeded from the cached merge-base report, is the long-term
  lever.

## Method

### What was mutated and which tests ran

- **Mutated:** `apps/<service>/src/capabilities/**/*.{ts,mts}`, excluding `messages.ts` ([#1009](https://github.com/rafaeltab/wallpaperdb/issues/1009)) and tests, following [#1002](https://github.com/rafaeltab/wallpaperdb/issues/1002). This found 14,674 mutants, compared with the 14,711 counted in [#1010](https://github.com/rafaeltab/wallpaperdb/issues/1010). The telemetry ignorer (−128) is not on `main` and was not applied.
- **Tests (approximation):** test tags are not applied yet ([#1006](https://github.com/rafaeltab/wallpaperdb/issues/1006)). I reused each service's existing mutation Vitest selection, which is its unit-boundary tests (`test/**/*.unit.test.ts`, or non-integration `*.test.ts` for Tags, Color Extractor and Wallpaper). These are the tests that can be [capability tests](../../../TESTING_GLOSSARY.md), because capability tests use no infrastructure. Two adjustments:
  - Wallpaper has no mutation config, so it mirrors Tags.
  - Factory excludes `test/assets.unit.test.ts`. That test serves the built frontend from `dist/`, which is HTTP adapter code, and the Stryker sandbox does not copy `dist/`.

  Integration-named tests that may drive capabilities are not included. That is why `NoCoverage` is high for Factory `board` and Color Extractor (see [Coverage caveat](#coverage-caveat)).
- **Stryker:** `@stryker-mutator/core` and `vitest-runner` 10.0.0, with the repository's patches. Settings: `coverageAnalysis: perTest`, `incremental: false` (cold), `timeoutMS: 5000`, and default `ignoreStatic: false`. The run uses plain Stryker, not the existing coordinator in `scripts/mutation*.ts`.
- **Instrumentation path:** the run uses Vite's module runner, not ADR 0016's split esbuild build, which is not implemented yet. Stryker's Vitest runner forces `pool: 'threads'`, and the native configs' `--import tsx` `execArgv` does not load TypeScript in worker threads. The dry run fails with `ERR_MODULE_NOT_FOUND` for `.js` specifiers. The advisory pilot on `main` fails the same way ([run 47828993340](https://github.com/rafaeltab/wallpaperdb/actions/runs/47828993340)). [#1004](https://github.com/rafaeltab/wallpaperdb/issues/1004) found Vite's cold time on the 195-mutant User slice (45 s) close to split esbuild (50 s), with identical verdicts. That suggests the build path is not the dominant cost.

### Hardware

- **CI:** `ci.yml` uses `ubuntu-24.04` and `mutation.yml` uses `ubuntu-latest`. For public repositories, both labels are "Linux | 4 | 16 GB | 14 GB | x64" ([GitHub-hosted runners reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)). Each runner reported 2 cores × 2 threads, but the CPU model differed between jobs: AMD EPYC 7763 (Zen 3), 9V74 (Zen 4) and 9V45 (Zen 5). Each job therefore notes the CPU it ran on.
- **Local:** AMD Ryzen 9 9955HX (16 cores / 32 threads, up to 5.06 GHz). To approximate CI, `taskset` pinned each run to two physical cores and their SMT siblings (for example CPUs 2,3,18,19), with Stryker `concurrency: 4`. Local runs of different services ran at the same time on disjoint core sets while other sessions used the machine. User's pinned 4-worker run took 360–371 s when quiet and 430 s under that contention.

## Per-service results (4 workers, cold)

| Service | Capability mutants | No coverage | Static | CI measured | CI runner CPU | Local measured (pinned) |
| --- | ---: | ---: | ---: | ---: | --- | ---: |
| Factory | 10,105 | 4,648 | 128 | **2,400 s (40.0 min)** | EPYC 9V74 | 1,808 s |
| Asset | 1,289 | 49 | 58 | 608 s | EPYC 9V45 | 635 s |
| User | 1,298 | 140 | 56 | 567 s | EPYC 7763 | 360–371 s |
| Gateway | 816 | 4 | 133 | 450 s | EPYC 9V74 | 408 s |
| Wallpaper | 214 | 16 | 9 | 142 s | EPYC 7763 | 125 s |
| Ingestor | 224 | 6 | 22 | 99 s | EPYC 7763 | 68 s |
| Variant Generator | 155 | 3 | 41 | 64 s | EPYC 7763 | 42 s |
| Color Extractor | 548 | 439 | 84 | 53 s | EPYC 7763 | 30 s |
| Tags | 25 | 0 | 2 | 20 s | EPYC 7763 | 16 s |
| **Total** | **14,674** | 5,305 | 533 | **4,403 s (73.4 min)** | | 3,503 s (58 min) |

The table shows Stryker wall time from start to report: instrumentation, the initial test run and every mutant. Job setup (`make install` and `make build`) added about 2 minutes per CI job. The Factory job ran from 18:35:30 to 19:17:35. Verdicts matched between CI and local runs apart from a few timing-sensitive `Timeout`/`Killed` flips: Factory had 238 timeouts on CI and 219 locally.

Per mutant (measured, CI, 4 workers): Factory takes 0.24 s of wall time per mutant overall, or 0.44 s per *covered* mutant. User takes 0.44 s per mutant, or 0.49 s per covered mutant. Asset and Gateway take 0.47–0.55 s per mutant. In worker-seconds, User took 0.85 s per mutant on 1 CI worker (1,108 s / 1,298).

**Compared with the earlier estimate:** #1013 assumed about 0.19 s per mutant on one worker. Measured single-worker User is 0.85 s per mutant on CI and 0.88 s locally, about 4.5× higher. The 45-minute estimate survives only because Factory's uncovered mutants are free and 4 workers help.

### Hardware variance (measured, then extrapolated)

The same User run took 567 s on an EPYC 7763 runner and 360–371 s locally, a ratio of 1.55. Factory took 2,400 s on a 9V74 runner and 1,808 s locally, a ratio of 1.33. If Factory lands on a 7763 runner, the *extrapolated* time is 1,808 s × 1.55 ≈ **2,800 s (47 min)**. Which runner a job gets is not controllable, so the 45-minute budget has to cover the slowest observed CPU.

### Coverage caveat

`NoCoverage` mutants are reported without running any test, so they make a run look cheap. Factory's `board` capability has 4,199 mutants, of which 4,138 have no coverage. Its other capabilities have 3,165 (`job`), 2,029 (`plan`), 689 (`observe`) and 23 (`restack`). When tag-based capability selection includes tests that exercise `board`, those mutants start costing time.

Extrapolated at Factory's measured CI rate (0.44 s per covered mutant at 4 workers):

| Scenario | Factory | All services (sum) |
| --- | ---: | ---: |
| Measured coverage | 40 min | 73 min |
| All mutants covered (extrapolated) | ~74 min | ~113 min |

The all-covered sum applies the same per-covered-mutant rate to the 439 uncovered Color Extractor mutants and the smaller gaps elsewhere. It is an upper-range estimate: new tests could be cheaper or more expensive than today's.

## Scaling with workers (User, 1,298 mutants, measured)

Local runs, pinned to whole physical cores, each core with its SMT sibling:

| Workers | CPUs | Wall | Speed-up vs 1 core |
| ---: | --- | ---: | ---: |
| 1 | 1 thread | 1,143 s | — |
| 2 | 1 core (2 threads) | 695 s | 1.0× |
| 4 | 2 cores (4 threads) | 360–371 s | 1.9× |
| 8 | 4 cores (8 threads) | 194 s | 3.6× |
| 16 | 8 cores (16 threads) | 121 s | 5.7× |

Scaling is near-linear per physical core up to 4 cores. The initial run is fixed at 15 s for User, plus instrumentation and the tail end of the run. It caps scaling at 8 cores at about 70% efficiency. SMT adds about 1.6× over one thread on the same core.

On CI (4 vCPU = 2 cores), User took 1,108 s with 1 worker (9V45), 723 s with 2 (9V74) and 567 s with 4 (7763). Different CPUs blur the comparison, but more workers on one runner buy at most about 2×. Getting more than that takes more cores: larger runners or more runners.

## Turborepo remote cache at the merge base

### How this repository is set up

- **Remote cache:** Vercel Remote Cache. `ci.yml` and `mutation.yml` run [`vercel/setup-turborepo-remote-cache-action`](https://github.com/vercel/setup-turborepo-remote-cache-action) with `id-token: write`. The action exchanges a GitHub OIDC token for a short-lived `TURBO_TOKEN`, and the team comes from the `TURBO_TEAM` repository variable ([Vercel: external CI/CD](https://vercel.com/docs/monorepos/remote-caching/external-ci-cd)). No `TURBO_TOKEN` secret exists.
- **Who gets the cache:** `USE_VERCEL_CACHE` enables the cache only for two actor IDs, and only on `pull_request` events (plus pushes to `main` in `ci.yml`). `mutation.yml`'s analysis step clears `TURBO_TOKEN`/`TURBO_TEAM`, so mutation never uses the remote cache today.
- **`test:mutation`** in [`turbo.json`](../../../turbo.json) is `cache: false`, so nothing can be fetched for it today. #1011 requires making it cacheable, with `reports/mutation/**` as outputs and complete inputs.

### What Turborepo hashes (primary docs)

- "Turborepo creates two hashes: a global hash and a task hash. If either of the hashes change, the task will miss cache." The global hash covers the lockfile's root dependencies, `globalDependencies`, `globalEnv` and behaviour-changing flags. The task hash covers the package's files (by default "all source-controlled files in the package directory", narrowed by `inputs`), its `package.json` dependencies and its dependency tasks' hashes ([Caching](https://turborepo.dev/docs/crafting-your-repository/caching)). The page never mentions the commit SHA.
- Strict environment mode is the default. Only `env`/`globalEnv` values are hashed; `passThroughEnv`/`globalPassThroughEnv` reach the task "without including them in the hash" ([Environment variables](https://turborepo.dev/docs/crafting-your-repository/using-environment-variables)).
- "If you run the same task on a different machine that is also authenticated to your Remote Cache, it will hit cache the first time it runs the task." On a hit, "Turborepo will restore the files from the cache" and replays logs ([Caching](https://turborepo.dev/docs/crafting-your-repository/caching)).
- `--affected` "is equivalent to `--filter=...[main...HEAD]`", and the base and head can be overridden with `TURBO_SCM_BASE`/`TURBO_SCM_HEAD`. A checkout that is too shallow marks every package changed, so use `fetch-depth: 0` (with `filter: blob:none`). Without `futureFlags.affectedUsingTaskInputs`, any changed file in a package selects all of its tasks ([`turbo run`](https://turborepo.dev/docs/reference/run)).
- **Vercel expires uploaded artifacts after 7 days** ([Vercel Remote Caching](https://vercel.com/docs/monorepos/remote-caching)). Vercel's branch/repository cache namespaces are documented for Vercel Builds and Vercel CI. The page does not say whether they apply to external CI using OIDC.

### What was demonstrated

1. **Cross-commit, cross-machine hash stability (measured).** Main's CI run for `2b137c0f9` ([run 47721527610](https://github.com/rafaeltab/wallpaperdb/actions/runs/47721527610), `turbo-runs-ci-1` artifact) restored almost every `test:unit`/`test:integration` task as `HIT REMOTE`. Those artifacts had been uploaded by earlier runs on other commits. Locally, on this branch's commit `9ea99c0f` (5 extra files outside every package's inputs), I ran `turbo run coverage --filter=// --dry=json`. **35 of 36 test-task hashes and the global external-dependency hash matched CI's exactly.** The one mismatch, `@wallpaperdb/ingestor#test:integration`, declares `env: ["GITHUB_ACTIONS"]`, which is set on CI and unset locally. Before the comparison, untracked measurement configs in `apps/*` also changed those apps' hashes. Default inputs include untracked, unignored files, so a CI job that writes files into a package before running Turbo changes its hash.
2. **Remote fetch from this branch (failed).** The research workflow's `remote-cache` job was run as a `push` to `research/mutation-run-duration`. The Vercel token exchange failed with `HTTP 400 … "Not authorized."`. The team's OIDC policy evidently restricts which workflows, branches or events may use the cache. The PR-time design needs the policy to admit the mutation workflow's `pull_request` runs. Everything else the fetch needs is shown by point 1 and by main's `HIT REMOTE` restores.

### Consequences for #1011

- **Mechanism:** check out the merge base and run `turbo run test:mutation --filter=<service>` with read-only remote cache (`--cache=remote:r`). A hit restores the report when main produced an artifact for those exact inputs. No checkpoint store is needed. Running `--dry=json` first reports hit or miss without executing anything.
- **Main must populate the cache.** Pushes to `main` have to run `test:mutation` for affected services, uncapped. Today a 73-minute serial run, or 40–47 minutes for Factory alone, does not fit inside a normal push job.
- **7-day expiry.** A service whose capability inputs have not changed for more than 7 days has no artifact at its merge-base hash. A PR that changes such a service misses the cache and must also run the target side, which doubles its cost, or skip the comparison. Unaffected services are not compared, so their expiry does not matter.
- **Hash hygiene:** keep CI-only and event-specific variables out of the mutation task's `env`. Include the Stryker config, Vitest config, ignorer plugin and lockfile-resolved Stryker version in its inputs. Do not write untracked files into packages before `turbo run`.

## Bottom line

A full capability-scoped run of every service does **not** fit 45 minutes as one CI job. The measured total is 73 minutes, about 28 minutes over, and about 113 minutes (extrapolated) once Factory's `board` gets test coverage. As separate jobs, every service except Factory fits easily, at 10 minutes or less. Factory is 40 minutes measured, about 47 minutes on the slowest runner CPU and about 74 minutes fully covered (both extrapolated), so it does not fit reliably either.

To close the gap, in order of effort:

1. **One job per affected service** (a matrix fed by `turbo ls --affected` or `--dry=json`), not one serial `turbo run test:mutation`. Several Stryker processes on one 4-vCPU runner only oversubscribe it. This brings the wall time down to the slowest service.
2. **Shard Factory by capability across runners.** Run `job` / `plan` / `board`+`observe`+`restack` as separate Stryker `mutate` sets, cached as separate Turbo tasks or outputs. Physical-core scaling is near-linear, so two or three 2-core runners give about 15–25 minutes each (extrapolated from 0.44 s per covered mutant). Larger GitHub runners are the alternative, but they are billed even for public repositories.
3. **Stryker incremental mode** seeded from the merge-base report fetched from the cache. [#1004](https://github.com/rafaeltab/wallpaperdb/issues/1004) measured warm runs at about 2 s with full reuse. Incremental mode makes PR cost proportional to the change rather than the service, and the full cold run only happens on `main`. This needs the split esbuild build from ADR 0016, and the cached report doubles as the incremental baseline.
4. Fix the OIDC policy and the `USE_VERCEL_CACHE` gate for the mutation workflow, and decide how to handle 7-day expiry for rarely changed services. Options: accept the occasional doubled run, or refresh the artifacts on `main` on a schedule.

## Caveats

- These are single cold runs per configuration, except User at 4 workers locally (three runs: 360, 371 and 430 s contended). On CI, each service ran once, on whichever CPU it was given.
- The test selection approximates future `scope/capability` tags (see [Method](#method)). Coverage, and therefore time, will change when tags land.
- The runs used the Vite module runner rather than ADR 0016's esbuild build. #1004 suggests the cold cost is similar, but I did not measure that here.
- `ignoreStatic` was left off. Static mutants (533 in total, 133 in Gateway) run every test and inflate Gateway's per-mutant cost.
