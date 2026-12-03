# Coverage reporting

Run `make coverage PACKAGE=gateway` to run a workspace's regular unit and integration test tasks and merge its coverage in `apps/gateway/coverage/workspace/`. Run `make coverage` to merge the workspace reports into the repository report in `coverage/`. Each non-root workspace with a `coverage` script supplies `coverage/workspace/coverage-final.json`. Root integration and Infra checks participate in repository validation and produce no coverage. Browser E2E runs through its separate workflow.

`make crap PACKAGE=gateway` scores the workspace's maintained `src/` files using its own workspace coverage report and writes `coverage/crap.tsv` inside the workspace. `make check-crap CRAP_THRESHOLD=…` runs the score check for the selected workspace. Omit `PACKAGE` to run the task independently in every workspace that defines it. The [CRAP configuration](../packages/coverage-tools/src/crap.config.mts) controls source exclusions.

Coverage retains dependency hits that Vitest recorded. For example, Gateway's tests contribute Core telemetry coverage to the repository report. Core's CRAP task reads Core's workspace report, which records Core's own tests. The [Turbo graph](../turbo.json) caches each workspace coverage and CRAP task using its declared inputs and upstream task hashes. Scripts and Coverage Tools run their test and coverage tasks uncached. The [shared merger](../packages/coverage-tools/src/coverage.mts) receives expected input reports and fails if a file is missing. `make coverage-summary` reads the most recent repository report.

Vitest uses [native Node configuration](../packages/vitest-config/src/index.ts) for Node and jsdom projects outside `apps/web`. Coverage tasks use unbundled JavaScript with source maps when the source needs transpilation. Node service tests and their subprocesses run the same build. Browser E2E starts that build for each Node service. Production images may ship bundles with the same entrypoint names. Vitest browser projects use the shared browser config.

The regular Vitest configs enable coverage by default. Unit and integration configs or project filters select tests and write their own reports. Combined suites write under `coverage/all/`. Mutation configs run the source files that Stryker edits.

[Web's Node and jsdom tests](../apps/web/vitest.config.ts) use the Vite module runner and report coverage for Web source. They load shared dependencies from their Node builds. The [runner decision](adr/0014-run-vitest-node-projects-with-native-node.md) explains why these dependency hits stay out of the Web unit report.

Use the filename without its extension to select a test with `make test-focused`, for example `make test-focused PACKAGE=web ARGS=public-profile-page.dom.test`. Compiled suites use Turbo watch for their `test:watch` scripts so edits rebuild the test files.

The [Vitest lint rules](../packages/biome-test-rules/src/native-vitest-config.ts) require a shared config helper and reject overrides of the module runner setting. In native Node tests, pass fake dependencies through explicit interfaces or replace methods on a dependency object.

The [shared JSON reporter](../packages/vitest-config/src/repo-relative-json.ts) writes repository-relative paths. The merger resolves those paths against its current checkout. The [CI validation job](../.github/workflows/ci.yml) runs `make coverage` and uploads the resulting LCOV report to Codecov.

## Mutation testing

Find the first five surviving mutants in Auth with a bounded local run.

```sh
nice -n 10 make test-mutation PACKAGE=auth ARGS='--survivors 5 --budget 60'
```

Use the directory basename of an enabled workspace from the [mutation inventory](../mutation.inventory.json). Survivor search checks all eligible source files in that workspace by default. Add `--files src/register-auth.ts` to investigate one file or `--scope changed --base origin/main` to check changes. The command prints each survivor's file, line, column, mutator and replacement. The JSON summary is saved under `reports/mutation/survivors/summary.json` inside the workspace. Mutants with no test coverage have their own count.

The search stops once it finds the requested number, finishes the selected scope, or runs out of time. An incomplete search can return a shortlist with fewer survivors than requested. Each enabled workspace exposes a `test:mutation` script through the shared binary. The [Turbo task](../turbo.json) builds its workspace dependencies before the mutation budget starts. Stryker instruments the selected workspace from source. It reads compatible local results during the search. Local mutation execution defaults to 60 seconds and allows at most 300 seconds including shutdown. Leave baseline runs to CI.

The [mutation workflow](../.github/workflows/mutation.yml) checks affected workspaces on pull requests and runs baseline analysis on a schedule. Its advisory job summary lists survivors, mutants without coverage, and progress for each selected workspace. The workflow also updates one report comment on same-repository pull requests. Counts in an incomplete run reflect the mutants processed so far. The `mutation-results` artifact contains the available reports and diagnostics, and the `mutation-checkpoint` artifact supplies compatible results for later CI runs.

## Converter maintenance

Vitest uses the stock V8-to-Istanbul converter. Changes to the converter, Vitest or compilation strategy require rerunning the coverage-tools workspace controls and full configured coverage.

## Branch counts

A mixed synchronous and awaited ternary can make V8 report a continuation range that undercounts a following guard. The [shared Biome rule](../packages/biome-test-rules/src/coverage-branches.ts) warns when a variable uses that ternary immediately before an `if` without an `else`. An explicit `else` gives the converter a range for the false path. The shared JSON reporter fails the Vitest run before writing a report with a negative hit count.

The same plugin warns when both arms of a variable initializer use `await` or both use `yield*`. Move the shared operator outside the ternary, as in `await (condition ? read() : load())`, so V8 records a single continuation.

When the reporter finds a negative count, identify the syntax that reproduces it. Search [WallpaperDB issues](https://github.com/rafaeltab/wallpaperdb/issues) and check the [coverage rules in Biome](../packages/biome-test-rules/src/coverage-branches.ts) for that pattern. If either already covers it, follow the existing guidance. If neither does, [file a WallpaperDB issue](agents/issue-tracker.md) with the smallest reproduction you can find and the observed count. Then try equivalent syntax and rerun coverage to verify that the count is correct and the tests still pass.

V8 information-loss cases, such as the yield range of an unadvanced generator, remain known limits. Crashed or forcibly terminated descendants may fail to flush recordings. Browser E2E and mutation execution use their own collection paths.
