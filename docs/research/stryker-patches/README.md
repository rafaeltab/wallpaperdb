# Stryker patches in the compiled mutation pipeline

Research for [#1015](https://github.com/rafaeltab/wallpaperdb/issues/1015): does the compiled mutation
pipeline of [ADR 0016](../../adr/0016-run-mutation-tests-on-compiled-output.md) still need
[`patches/stryker-instrumenter-10.0.0.patch`](../../../patches/stryker-instrumenter-10.0.0.patch) and
[`patches/stryker-vitest-10.0.0.patch`](../../../patches/stryker-vitest-10.0.0.patch)?

Measured on 2026-12-07 at `45f891be6` (main) with Node 22.22.3, Vitest 5.0.2, esbuild 0.25.12 and
TypeScript 5.9.3. Four Stryker variants were installed outside the workspace; every variant shares the
repository's single Vitest install, so only Stryker differs:

| Variant | Stryker packages |
| --- | --- |
| `p100` | 10.0.0 with both repository patches (byte-identical to the pnpm-patched copies) |
| `u100` | 10.0.0, unpatched |
| `u1011` | 10.1.1, unpatched (latest release; 10.1.1 is a re-release of 10.1.0) |
| `i1011` | 10.1.1 with only the instrumenter patch |

The harness is in [`harness/`](harness/), and the results are in [`harness/results/`](harness/results/).

## Answer

- **On Stryker 10.0.0: yes.** Unpatched 10.0.0 is badly wrong with Vitest 5. On the real User Profile
  slice (640 mutants), unpatched 10.0.0 reports **564 Survived and 9 Killed**. Patched, it reports 155
  Survived and 418 Killed. The cause is the test-name separator: Vitest 5 joins suite names with `' > '`.
  10.0.0 selects tests with names joined by `' '`, so a runtime mutant covered only by tests inside a
  `describe` runs zero tests and survives. Unpatched 10.0.0 also reports a static mutant that makes a
  module throw on import as `Survived`.
- **On Stryker 10.1.1: no patch is needed for the decided pipeline.** Unpatched 10.1.1 produces **the
  same verdicts and the same killing and covering tests as patched 10.0.0 for all 640 mutants** of the
  real slice, cold and warm. Incremental reuse is complete: 640 of 640 on the second run. 10.1.0 fixed
  the separator and the suite-failure hunks upstream.
- **One hunk still changes verdicts on 10.1.1, but only in an edge case: the empty-coverage fallback.**
  When no selected test reaches any mutated file, the runner reports no coverage at all. Stryker then
  runs every test against every mutant and reports them `Survived` instead of `NoCoverage`. Examples
  are a service with no capability-tagged tests yet, or a `mutate` set that no tagged test imports. This
  is upstream issue [#6256](https://github.com/stryker-mutator/stryker-js/issues/6256), with the open
  fix [#6275](https://github.com/stryker-mutator/stryker-js/pull/6275). It does not occur once any
  selected test reaches any mutant.
- **The other differences on 10.1.1 are by design or diagnostic only:**
  - A static mutant that makes a capability test file fail at import is `RuntimeError` upstream, but
    `Killed` with an empty `killedBy` under the patch.
  - An unhandled error that Vitest serializes crashes and restarts the runner upstream, while the patch
    stringifies it. The mutant is `RuntimeError` either way.
- **The `m<n>` mutant IDs do not affect verdicts or incremental matching.** They only speed up the
  coverage counters in hot loops of files whose mutant IDs are above about 1,000. On Factory's full
  capability dry run, with 15,709 mutants, the difference was not measurable.
- **Recommendation:** upgrade to Stryker 10.1.1 and drop both patches. Set `isolate: true` in the Vitest
  config Stryker loads; the default is already `true`, but Gateway and Color Extractor configs disable
  it. Either avoid running Stryker on a slice that no tagged test reaches, or carry the one-hunk coverage
  fallback until #6275 ships. Expect one cold run after the upgrade, because 10.1.1 adds test locations
  to the incremental test identity (see [Incremental reuse](#incremental-reuse)).

## Per hunk

"Real slice" means the User Profile capability through the split esbuild build with Vitest tag selection
([below](#real-slice)). "Micro" means the focused scenarios in [`harness/micro`](harness/micro).

| Hunk | Needed? | What it fixes | Evidence | Upstream / replacement |
| --- | --- | --- | --- | --- |
| Instrumenter: mutant ID `m<n>` instead of `<n>` | **No** for verdicts and incremental mode. Only for performance in hot loops over high-ID mutants. | Numeric-looking IDs make each test's coverage counter object use sparse dictionary elements once IDs pass about 1,000. Every counter update gets slower. | Microbenchmark of the instrumenter's own counter: IDs from 9000 cost 52–81 ns per update, against 9–17 ns with `m9000`. IDs from 0 or 1000 show no difference ([`coverage-counters.txt`](harness/results/coverage-counters.txt)). Factory dry run (15,709 mutants, 733 tests), 3 alternating runs: net test time 3.7/3.8/4.0 s without the patch, 3.6/4.5/4.0 s with it, which is noise ([`factory-dry-run.json`](harness/results/factory-dry-run.json)). Real slice: `i1011` = `u1011` on all 640 mutants. Mutant IDs are not part of incremental matching: renaming every ID in a report to `m<n>` still reused 18/18. | No upstream issue; `main` (`43a059b3b`) still uses `nextMutantId.toString()`. The original trigger was Web's GIF test, which is outside the capability pipeline. Drop the patch; if a hot loop regresses, file an upstream issue instead of a patch. |
| Runner: test names joined with `' > '` (`test-helpers.js`, `stryker-setup.js`) | **Yes on 10.0.0. Not on 10.1.1.** | Vitest 5 matches `testNamePattern` against the suite chain joined with `' > '`. With `' '`, a runtime mutant covered only by tests inside a `describe` selects no test and survives. | Real slice, unpatched 10.0.0: 409 of 640 mutants differ, with 564 Survived against 155. Micro `capability`: every runtime mutant whose tests sit in a `describe` survives under `u100`, while top-level tests still kill. | Fixed in 10.1.0, "support vitest v5" ([#6214](https://github.com/stryker-mutator/stryker-js/issues/6214)). 10.1.1 picks `' > '` for Vitest ≥ 5 and `' '` otherwise. Replace the hunk by upgrading. |
| Runner: `project.config.isolate = true` | **No.** | Forces a fresh worker per test file. | Vitest 5.0.2 defaults `isolate` to `true`. With `isolate: false` in the loaded config, `u1011` gave the same verdicts as `p100` (micro `no-isolate`). A probe showed that unpatched Stryker does honour `isolate: false`: two files shared one worker within a run. But every Stryker run starts a new worker, so static mutants still activate before import. | Plain configuration: set `isolate: true` in the mutation Vitest config. Gateway's and Color Extractor's base configs use `isolate: false`. Keeping isolation also avoids open [#6352](https://github.com/stryker-mutator/stryker-js/issues/6352), where coverage accumulates quadratically without isolation. |
| Runner: default `{ static: {}, perTest: {} }` coverage when none was read (`perTest` only) | **Only when no selected test reaches any mutant.** | Without coverage, Stryker treats coverage as unavailable. It runs all tests for every mutant and reports `Survived` instead of `NoCoverage`. | Micro `only-uncovered`: `p100` reports NoCoverage; `u100` and `u1011` report Survived. This does not occur when any tagged test reaches any mutant: in micro `capability`, the uncovered file is NoCoverage in all variants. A tag-filtered file whose tests are all skipped runs no hooks, so it reports no coverage either. | Open upstream: issue [#6256](https://github.com/stryker-mutator/stryker-js/issues/6256), PR [#6275](https://github.com/stryker-mutator/stryker-js/pull/6275) (the same fix, in the setup file). Until it ships, skip Stryker for a slice with no reachable tagged test, or keep only this hunk. |
| Runner: failed suite file → `Killed` (`mutantRun`) and → `Error` (`run`) | **Yes on 10.0.0. Not on 10.1.1**, unless you want `Killed` rather than `RuntimeError`. | A mutant that makes a test file fail at import or collection leaves no failed test. 10.0.0 then reports `Survived`. | Micro `capability`: the three `Intl.NumberFormat` string mutants that throw `RangeError` at import are `Killed` (empty `killedBy`) under `p100`, `Survived` under `u100` and `RuntimeError` under `u1011`. Micro `collection`: an untagged file's `describe` body throws. That gives `Killed` under `p100`, an optimistic leak, because no capability test detected it. It gives `Survived` under `u100` and `RuntimeError` under `u1011`. Real slice: no static mutant throws at import; all three variants agree. | Fixed in 10.1.0, [#6269](https://github.com/stryker-mutator/stryker-js/pull/6269) for [#6150](https://github.com/stryker-mutator/stryker-js/issues/6150) and [#6255](https://github.com/stryker-mutator/stryker-js/issues/6255). Upstream reports these as errors, outside the score, which is more honest for untagged collection failures. A patched `Killed` with an empty `killedBy` is never reused by incremental mode (below). |
| Runner: error stringification falls back to `util.inspect` | **No** for verdicts. Diagnostics only. | Vitest records an unhandled worker error as a plain serialized object. `errorToString` calls `String()` on it, and the runner crashes with `TypeError: Cannot convert object to primitive value`. | Micro `noisy`: the mutant is `RuntimeError` in every variant. Unpatched, the reason is "Test runner crashed. Tried twice to restart it…", the original message is lost, and Stryker restarts the runner twice. Patched, the reason carries the error. | Open upstream: issue [#6233](https://github.com/stryker-mutator/stryker-js/issues/6233), PR [#6358](https://github.com/stryker-mutator/stryker-js/pull/6358). Worth upstream support; not worth a local patch. |
| Runner: `errorsSet.clear()` in `resetContext` | **No.** | Prevents unhandled errors from one run leaking into the next. | Vitest 5.0.2 already calls `state.clearErrors()` at the start of every test run (`vitest/dist/chunks/index.C-uw7tH9.js`, `runFiles` around line 21052). In micro `noisy`, the mutants after the erroring one were unaffected in every variant. | Nothing to replace. |

## Incremental reuse

| Scenario | `p100` | `u100` | `u1011` |
| --- | --- | --- | --- |
| Real slice, warm run after cold run | 640 / 640 | 640 / 640 | 640 / 640 (`i1011` too) |
| Micro, warm run after cold run | **15 / 18** | 18 / 18 | 18 / 18 |
| Micro, seeded with `p100`'s report | — | 6 / 18 | **0 / 18** |
| Real slice, `u1011` seeded with `p100`'s report | — | — | **92 / 640** |
| Micro, `u1011` seeded with its own report after renaming IDs to `m<n>` | — | — | 18 / 18 |

- Stryker matches mutants by file, mutator, location and replacement. It matches tests by file, name and
  start position. Mutant IDs are not part of the match
  ([`incremental-differ.ts`](https://github.com/stryker-mutator/stryker-js/blob/v10.0.0/packages/core/src/mutants/incremental-differ.ts),
  "Mutant: file name, mutator name, location and replacement"). The `m<n>` IDs are therefore neutral,
  as the renamed-ID run shows.
- `p100`'s missing 3 of 18 are the import-throwing mutants that the patch marks `Killed` with no killing
  test. The differ reuses a killed mutant only while one of its killing tests is unchanged, so a kill
  with an empty `killedBy` reruns every time (`mutantCanBeReused`, same file).
- Separator differences break matching: test names change between `' '` and `' > '`.
- 10.1.1 reports test locations ([#6188](https://github.com/stryker-mutator/stryker-js/issues/6188)) and
  adds them to the test identity. Reports from patched 10.0.0 have none, so after the upgrade most
  covered results no longer match. Only 92 of 640 carried over. Plan one cold run per service when
  upgrading.

## Method

### Real slice

[`harness/real/run-real.mjs`](harness/real/run-real.mjs) runs a variant's Stryker from `apps/user` (after
`make build PACKAGE=user`):

- **Split esbuild build** ([`real/build.mjs`](harness/real/build.mjs)): `node build.mjs test` compiles
  `test/**/*.ts` unbundled to `dist/compiled/test` before Stryker starts. Stryker's `buildCommand`
  (`node build.mjs src`) compiles the instrumented `src/**/*.ts` in the sandbox.
- **Mutated:** `src/capabilities/profile/**/*.ts` (640 mutants, 34 static).
- **Selection by Vitest tag:** capability tags are not applied yet
  ([#1006](https://github.com/rafaeltab/wallpaperdb/issues/1006)), so the test build adds
  `{ tags: ['scope/capability'] }` to the `Profiles capability` suite. The Vitest config Stryker loads
  ([`real/vitest.stryker-patches.config.ts`](harness/real/vitest.stryker-patches.config.ts)) includes
  every compiled unit test and sets `tagsFilter: ['scope/capability']`. 39 tests run; the other 15 files
  load but are skipped. No Stryker `testFiles`.
- **Stryker:** `coverageAnalysis: perTest`, `disableBail: true` (so `killedBy` lists every failing test),
  `concurrency: 4`, `incremental: true`, `related: false`. Two runs per variant: cold, then warm on
  unchanged input.
- [`compare.mjs`](harness/compare.mjs) pairs mutants by file, location, mutator and replacement, and
  compares status, killing tests and covering tests by name. It normalizes `' > '` to `' '` so that the
  separator alone does not count as a difference. Output:
  [`real-compare.txt`](harness/results/real-compare.txt) and
  [`real-summary.json`](harness/results/real-summary.json).

### Micro scenarios

[`harness/run-micro.mjs`](harness/run-micro.mjs) copies [`harness/micro`](harness/micro) into each variant
and runs it the same way, with the same split build, tag filter and native Node loading
(`viteModuleRunner: false`, as `defineNativeConfig` sets). It uses `concurrency: 1`. Output:
[`micro-compare.txt`](harness/results/micro-compare.txt) and `micro-<variant>.json`.

| Scenario | What it isolates |
| --- | --- |
| `capability` | Nested `describe` names (two levels), a single `describe`, a top-level test, a static constant, `Intl` mutants that throw on import, an untagged test, and an uncovered file in the same run |
| `only-uncovered` | `mutate` contains only a file that no selected test imports |
| `noisy` | A mutant leaves a timer error behind without failing a test |
| `no-isolate` / `isolate-config` | `isolate: false` versus `isolate: true` in the loaded Vitest config |
| `collection` | A static mutant asserted only outside the capability tag, used by an untagged file's `describe` body |
| `incremental`, `incremental-from-p100`, `incremental-renamed-ids` | Warm reuse, cross-variant reuse and mutant-ID independence |

### Performance

- [`bench/coverage-counters.mjs`](harness/bench/coverage-counters.mjs) copies the instrumenter's
  `stryCov_9fa48` counter. It runs 200 tests × 20,000 calls, each covering 20 mutant IDs, starting at
  0, 1000 and 9000, either numeric or `m`-prefixed.
- [`bench/factory-dry-run.mjs`](harness/bench/factory-dry-run.mjs) times Stryker's initial test run
  (`dryRunOnly`). It covers Factory's capability code (excluding `messages.ts`) with its compiled unit
  tests, alternating `u1011` and `i1011` three times.

### Reproduce

```sh
make install && make build PACKAGE=user && make build PACKAGE=factory
cd docs/research/stryker-patches/harness
./setup.sh                                   # installs the four variants under variants/
for v in p100 u100 u1011; do node run-micro.mjs $v; done
node real/run-real.mjs --prepare             # compiles the User tests once
for v in p100 u100 u1011 i1011; do node real/run-real.mjs $v; done
node real/run-real.mjs u1011 --seed p100 --runs 1
node compare.mjs micro; node compare.mjs real; node slim-real.mjs
node bench/coverage-counters.mjs; node bench/factory-dry-run.mjs 3
```

The real-slice and Factory scripts leave `vitest.stryker-patches.config.ts`, `reports/stryker-patches/`
and `.stryker-tmp-*` in the app, and replace its `dist/compiled`. Delete them and run `make build`
afterwards.

## Why (primary sources)

- **Upstream changes since 10.0.0:** the [10.1.0 release notes](https://github.com/stryker-mutator/stryker-js/releases/tag/v10.1.0)
  list "support vitest v5" (#6214), "report mutant collection failures instead of surviving mutants"
  (#6269), "report test locations" (#6188) and "do not select tests whose name only starts with a filtered
  name" (#6246). The [10.1.1 release notes](https://github.com/stryker-mutator/stryker-js/releases/tag/v10.1.1)
  say it is a re-release of 10.1.0. A `diff -r` of the published 10.0.0 and 10.1.1 `vitest-runner`
  packages shows each change:
  - `VITEST_MODERN_TEST_NAME_SEPARATOR = ' > '`, chosen when the Vitest version is `>= 5.0.0-0`;
  - `fileErrors` collected from `state.getFiles()` with `result.state === 'fail'` and returned as
    `DryRunStatus.Error`;
  - `includeTaskLocation: true`;
  - and an end-anchored name pattern.

  The runner still forces nothing about `isolate`, still returns `readMutantCoverage()` unchanged, still
  maps `errorsSet` through `errorToString`, and has no `errorsSet.clear()`. The `instrumenter` diff
  touches only the update-operator mutator.
- **Upstream `main` (`43a059b3b`, 2026-12-04):** the instrumenter's `mutant-collector.ts` still uses
  `this.nextMutantId.toString()`, and the runner's `dryRun` still returns `readMutantCoverage()` without
  a fallback.
- **Vitest 5.0.2:** the `isolate` default is `true` (`dist/chunks/defaults.D2ip7f-X.js`), and
  `Vitest.runFiles` calls `this.state.clearErrors()` before each run
  (`dist/chunks/index.C-uw7tH9.js`).
- **Why the patch hunks existed:** [6a1813d69](https://github.com/rafaeltab/wallpaperdb/commit/6a1813d69)
  added the runner patch with the staged mutation pilot. At that time, `CONTRIBUTING.md` said it "fixes
  nested selection, module isolation, and the empty-coverage fallback that otherwise reports entirely
  uncovered scopes as survivors". [cf016e067](https://github.com/rafaeltab/wallpaperdb/commit/cf016e067)
  added the instrumenter patch for Web's native baseline. Its `CONTRIBUTING.md` text said that
  "numeric-looking IDs can put a test's sparse coverage counters into a slower representation as the
  instrumented scope grows", and the patch was kept for the large clear-code GIF test.

## Caveats

- **Single real slice.** User Profile has 34 static mutants, and none throws at import. A service whose
  module-level code throws on mutation (for example `Intl` or schema construction) will show
  `RuntimeError` under 10.1.1 where the patch showed `Killed`. Its mutation score then excludes those
  mutants instead of counting them as kills.
- **Tags were injected by the harness**, not applied in the source (#1006). The selection mechanism is
  the one decided; only the tag placement is synthetic.
- **Timings are single runs, with variants running in parallel on one machine.** Only the verdicts and
  reuse counts are compared here. Per-variant wall time is not a performance result.
- **Instrumenter performance** was measured on Factory's unit suites and a microbenchmark. A test with a
  hot loop over code whose mutant IDs are in the thousands would still be several times slower per
  coverage update without the patch. Web was not measured, because it is outside the capability pipeline.
- **The runner crash on serialized unhandled errors** restarts the worker twice per affected mutant. In a
  service with many such mutants, that adds startup time, but it does not change verdicts.
- **The isolation probe** was run on 10.0.0. On 10.1.1, `isolate: false` gave the same verdicts, but the
  worker sharing was not probed separately.
