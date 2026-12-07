# Selecting mutation tests by Vitest tag: static mutants

Research for [#1014](https://github.com/rafaeltab/wallpaperdb/issues/1014): when the capability tag filter
lives in Vitest's configuration, are static mutants still activated before modules are imported, and
killed? Background: [ADR 0016](../../adr/0016-run-mutation-tests-on-compiled-output.md) chose Vitest
configuration over Stryker's `testFiles` because `testFiles` made a module-level-constant mutant falsely
survive.

Measured on 2026-12-07 with Vitest 5.0.2, `@stryker-mutator/core` and `@stryker-mutator/vitest-runner`
10.0.0 (the vitest-runner with the repository's [patch](../../../patches/stryker-vitest-10.0.0.patch)),
Node 22.22.3. The prototype is in [`harness/`](harness/) and per-run results are in
[`harness/results.json`](harness/results.json).

## Answer

- **A tag filter in Vitest's configuration is safe.** Static mutants are activated before import and
  killed only by tagged tests. This holds wherever the filter is set: in the config file Stryker loads
  (`vitest.configFile`, root `test.tagsFilter`, which also applies to the declared `test.projects`), in a
  `test.projects` entry, or by a plugin's `configureVitest` hook. All of these give the same verdicts as
  the Vitest `include` control.
- **Stryker's `testFiles` is unsafe, with or without a tag filter.** Any `testFiles` value gives static
  mutants a test filter. Stryker then activates them at runtime, in `beforeAll`, after the source
  module's constants have been evaluated, so they falsely survive. Adding a Vitest tag filter does not fix this.
- **A CLI `--tags-filter` cannot be passed through Stryker's Vitest runner.** The runner builds Vitest
  with fixed options and accepts only `vitest.configFile`, `vitest.dir` and `vitest.related`. Adding
  `vitest.tagsFilter` to Stryker's options fails schema validation. Put the filter in a Vitest config file,
  such as a dedicated mutation config named by `vitest.configFile`.
- **Untagged tests do not kill mutants or provide coverage**, but untagged test *files* are still imported.
  The tag filter is applied after collection. Collection-time code in an untagged file, such as a
  `describe` body or top-level code, runs with the static mutant active. If it throws, the repository's
  runner patch reports the mutant `Killed` (`Suite failed`) with an empty `killedBy`.
- **Suite-level tags work.** Tests inside `describe(..., { tags: ['scope/capability'] })` inherit the tag,
  are selected, and kill both static and runtime mutants. So does a test-level tag in a file that also has
  untagged tests; the untagged tests in that file are skipped.

## Why (primary sources)

### Stryker decides activation from the test filter, not from Vitest

- The mutant planner gives a static mutant `testFilter: this.globalTestFilter`, "run all tests", unless
  `ignoreStatic` is on. `globalTestFilter` is set only when Stryker's `testFiles` matched files. Each run
  plan then gets `mutantActivation: testFilter ? 'runtime' : 'static'`
  ([`mutant-test-planner.ts`](https://github.com/stryker-mutator/stryker-js/blob/v10.0.0/packages/core/src/mutants/mutant-test-planner.ts),
  lines 70, 104–135, 211 in the installed 10.0.0 source). With `testFiles`, every static mutant becomes
  `runtime`. With a Vitest-side filter, Stryker has no `globalTestFilter`, so static mutants stay
  `static`.
- The Vitest runner's setup file sets `ns.activeMutant` at the file's top level when activation is
  `static`. It is a Vitest `setupFiles` entry, so it runs before the test file imports source. With
  `runtime`, it sets `ns.activeMutant` in `beforeAll`, after the imports
  ([`stryker-setup.ts`](https://github.com/stryker-mutator/stryker-js/blob/v10.0.0/packages/vitest-runner/src/stryker-setup.ts),
  lines 29–34). The runner prepends this file to every project's `setupFiles` and, with the repository's
  patch, forces `isolate = true`, so each run re-imports the source.
- StrykerJS documents static mutants as "executed once on startup instead of when the tests are
  running". By default, all tests run against them in a fresh environment. `ignoreStatic` marks them
  `Ignored` ([Static mutants](https://stryker-mutator.io/docs/mutation-testing-elements/static-mutants/)).
- For runtime mutants, the runner turns the covering test IDs into a `testNamePattern` regex and passes
  their files to `ctx.start()` (`vitest-test-runner.ts`, lines 225–242). Vitest applies the name pattern
  and the tag filter together (below), so a tag filter cannot widen a runtime mutant's test set.

### The runner exposes no way to pass Vitest CLI flags

- `init()` calls `createVitest('test', { config: this.options.vitest?.configFile, pool: 'threads',
  maxWorkers: 1, coverage: { enabled: false }, … })`. It passes no `tagsFilter` and forwards no CLI
  arguments (`vitest-test-runner.ts`, line 143). The options schema has only `dir`, `related` and
  `configFile`
  (`dist/schema/vitest-runner-options.json` in the installed package; the generated
  `src-generated/vitest-runner-options.ts` lists the same three).
  Measured: `vitest: { tagsFilter: [...] }` → `ERROR OptionsValidator Config option "vitest" must NOT
  have additional properties`.

### Vitest filters tags at collection, not at file selection

- Vitest documents `--tags-filter` on the CLI and `tagsFilter` for `startVitest`/`createVitest`. It says
  "Tags are inherited from parent suites, so all tests inside a tagged `describe` block will automatically
  have that tag" ([Test tags](https://vitest.dev/guide/test-tags)). The guide does not document a
  config-file `tagsFilter`. It is part of the config types (`tagsFilter?: string[]`, "Tags expression to
  filter tests to run") and is listed in `PROJECT_CLI_OVERRIDES`. Measured: `test.tagsFilter` in a config
  file and in a project entry both filter (plain `vitest run`: 3 passed, 3 skipped, 1 file skipped).
- In the worker, `collectTests` imports each test file. Only then does it call
  `interpretTaskModes(file, testNamePattern, …, testTagsFilter ?? defaultTagsFilter, …)`, with
  `defaultTagsFilter` built from `config.tagsFilter`. Tests that do not match are marked skipped
  (`vitest/dist/chunks/run.C5UmxDPh.js`, around line 3478, in 5.0.2). The tag filter therefore never
  removes a file before import. That is why collection-time code in untagged files still runs.
- Vitest strips `tagsFilter` from the *programmatic* overrides it passes from the root to projects. Its
  comment says "`tagsFilter` is CLI-only; `PROJECT_CLI_OVERRIDES` applies it per project"
  (`dist/chunks/index.C-uw7tH9.js`, around lines 12658 and 14812). Stryker passes no `tagsFilter`
  programmatically, so this path is not involved. Measured: a project's own `tagsFilter` filters, and so
  does a root config-file `tagsFilter` when the tests are declared in `test.projects`.

## Method

[`harness/`](harness/) is a self-contained JS package. It runs real Stryker against the repository's
installed, patched packages (`link-deps.sh` symlinks them in after `make install`).

- **Source** ([`src/limits.js`](harness/src/limits.js)):
  - **S1** is a static mutant in `MAX_TAGS = 2 + 1`, asserted by tagged and untagged tests.
  - **S2** is a static mutant in `SEPARATOR = 1 + 1`, asserted only by untagged tests.
  - **R1** is runtime mutants in `canAddTag`, asserted by tagged and untagged tests.
  - **R2** is runtime mutants in `joinWidth`, asserted only by untagged tests.
- **Tests:**
  - [`capability-suite.test.js`](harness/test/capability-suite.test.js) has a suite-level
    `scope/capability` tag.
  - [`mixed.test.js`](harness/test/mixed.test.js) has one test-level-tagged test and one untagged test.
  - [`detail.test.js`](harness/test/detail.test.js) is untagged.
  - [`test-collection/untagged-collection.test.js`](harness/test-collection/untagged-collection.test.js)
    is untagged and has collection-time code that throws when S2 is mutated. Only the last scenario
    includes it.
- **Stryker:** `coverageAnalysis: perTest`, `disableBail: true` (so `killedBy` lists every failing
  test), `concurrency: 1`, `incremental: false`, default `ignoreStatic: false`, `vitest.related` default
  (`true`). Run with `node run.mjs [scenario…]`.

## Results

`killedBy` names come from the Stryker JSON report. "Tagged" means the suite-tagged and test-tagged tests.

| Configuration | S1 static (tagged + untagged) | S2 static (untagged only) | R1 runtime (tagged + untagged) | R2 runtime (untagged only) | Verdict |
| --- | --- | --- | --- | --- | --- |
| Baseline, no filter | Killed by 3 tagged + 2 untagged | Killed by 3 untagged | Killed by suite-tagged + untagged | Killed by untagged | reference |
| **Control:** Stryker `testFiles: [capability-suite]` | **Survived** | Survived | Killed by suite-tagged | NoCoverage | **unsafe** (false survivor) |
| **Control:** Vitest `include: [capability-suite]` | Killed by 2 suite-tagged | Survived | Killed by suite-tagged | NoCoverage | safe |
| Root config `test.tagsFilter` via `vitest.configFile` | Killed by 2 suite-tagged + test-tagged | Survived | Killed by suite-tagged | NoCoverage | **safe** |
| Project config `projects[].test.tagsFilter` | Killed by 2 suite-tagged + test-tagged | Survived | Killed by suite-tagged | NoCoverage | **safe** |
| Root `test.tagsFilter` with tests declared in `test.projects` | Killed by 2 suite-tagged + test-tagged | Survived | Killed by suite-tagged | NoCoverage | **safe** |
| Plugin `configureVitest` sets `tagsFilter` | Killed by 2 suite-tagged + test-tagged | Survived | Killed by suite-tagged | NoCoverage | **safe** |
| Stryker option `vitest.tagsFilter` (CLI-flag analogue) | — | — | — | — | **not possible**: config validation error |
| Root `tagsFilter` **+** Stryker `testFiles` | **Survived** | Survived | Killed by suite-tagged | NoCoverage | **unsafe** |
| Root `tagsFilter` + `ignoreStatic: true` | Ignored | Ignored | Killed by suite-tagged | NoCoverage | safe, but static mutants are not tested |
| Root `tagsFilter` + untagged file with collection-time code | Killed by 2 suite-tagged + test-tagged | **Killed**, `killedBy: []`, "Suite failed: …untagged-collection.test.js: RangeError" | Killed by suite-tagged | NoCoverage | safe, but leaks (see caveats) |

Observations:

- Every tag-filter configuration matches the Vitest `include` control exactly, and the tagged test in
  `mixed.test.js` adds one more killer. Untagged tests never appear in `killedBy` or `coveredBy`, so
  S2 survives and R2 has no coverage, as capability selection intends.
- The `testFiles` control reproduces ADR 0016's false survivor: S1 is asserted by both selected tests, yet
  it survives. The same happens with a tag filter added. In both cases Stryker's own `testFiles` is the
  cause.

## Caveats

- **Untagged files still load.** The tag filter skips tests, not files. A static mutant that breaks an
  untagged file's import or `describe` body is reported `Killed` with no killing test. This mutant
  should be `Survived` under capability-only selection. The leak needs collection-time logic in a
  non-capability file that depends on mutated source. It makes the score optimistic, never pessimistic.
  To avoid it, narrow `include` to the files that can hold capability tests, alongside the tag
  filter. The `Killed` verdict comes from the repository's
  [vitest-runner patch](../../../patches/stryker-vitest-10.0.0.patch), which turns a failed suite into
  `Killed`. Upstream behaviour for this case was not measured.
- **Untagged files cost time.** Every untagged file is still imported and collected in every static-mutant
  run, and every static mutant reruns the whole selection.
- **`tagsFilter` in a config file is undocumented.** The Vitest 5 guide documents only the CLI and
  programmatic forms. The config key works in 5.0.2 and is typed, but a minor release could change it.
  Check it again when upgrading Vitest. A plugin `configureVitest` hook gives the same result.
- **Projects inherit the root `tagsFilter` only by measurement.** Vitest strips the *programmatic* filter
  before passing config to projects. A root config-file filter did apply to inline projects in 5.0.2.
  Setting the filter on each project removes the dependence on this.
- **Plain JavaScript, not ADR 0016's split esbuild build.** Activation timing is decided by Stryker's
  planner and the Vitest setup file. It does not depend on how the instrumented code was built. ADR 0016's
  prototypes already showed the esbuild path gives the same verdicts as Vite. A wallpaperdb service slice
  was not run, because test tags are not applied yet
  ([#1006](https://github.com/rafaeltab/wallpaperdb/issues/1006)).
- **Single-mutant scale.** Concurrency 1, two static mutants. The mechanism is deterministic, but timing
  effects at scale were not studied.
