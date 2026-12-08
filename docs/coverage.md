# Coverage reporting

Run `make coverage PACKAGE=gateway` to run a workspace's regular unit and integration test tasks and merge its coverage in `apps/gateway/coverage/workspace/`. Run `make coverage` to merge the workspace reports into the repository report in `coverage/`. Each non-root workspace with a `coverage` script supplies `coverage/workspace/coverage-final.json`. Root integration and Infra checks participate in repository validation and produce no coverage. Browser E2E runs through its separate workflow.

`make crap PACKAGE=gateway` scores the workspace's maintained `src/` files using its own workspace coverage report and writes `coverage/crap.tsv` inside the workspace. `make check-crap` fails when a function in the selected workspace scores above the repository limit of 12, which the [Makefile](../Makefile) sets as the default `CRAP_THRESHOLD`. Pass `CRAP_THRESHOLD=…` to check against another limit locally; CI always uses the default. Omit `PACKAGE` to run the task independently in every workspace that defines it. The [CI validation job](../.github/workflows/ci.yml) runs `make check-crap` for every workspace that defines it, so a function scoring above 12 fails CI. The check compares unrounded scores, so a score shown as `12.000` can still fail; complexity 9 at two-thirds coverage computes to 12.000000000000004. Lower such a function's CRAP further rather than rounding the check. `check-crap` prints this guidance when a function exceeds the limit by less than 0.1. The [CRAP configuration](../packages/coverage-tools/src/crap.config.mts) controls source exclusions.

Coverage retains dependency hits that Vitest recorded. For example, Gateway's tests contribute Core telemetry coverage to the repository report. Core's CRAP task reads Core's workspace report, which records Core's own tests. The [Turbo graph](../turbo.json) caches each workspace coverage and CRAP task using its declared inputs and upstream task hashes. Scripts and Coverage Tools run their test and coverage tasks uncached. The [shared merger](../packages/coverage-tools/src/coverage.mts) receives expected input reports and fails if a file is missing. `make coverage-summary` reads the most recent repository report.

Coverage and CRAP tasks build the CLI through the explicit Turbo dependency on `build:tools`. [ADR 0015](adr/0015-scope-coverage-tool-cache-invalidation.md) explains how the task graph keeps CLI changes out of application build caches.

Vitest uses [native Node configuration](../packages/vitest-config/src/index.ts) for Node and jsdom projects outside `apps/web`. Coverage tasks use unbundled JavaScript with source maps when the source needs transpilation. Node service tests and their subprocesses run the same build. Browser E2E starts that build for each Node service. Production images may ship bundles with the same entrypoint names. Vitest browser projects use the shared browser config.

The regular Vitest configs enable coverage by default. Unit and integration configs or project filters select tests and write their own reports. Combined suites write under `coverage/all/`. Mutation configs run the source files that Stryker edits.

[Web's Node and jsdom tests](../apps/web/vitest.config.ts) use the Vite module runner and report coverage for Web source. They load shared dependencies from their Node builds. The [runner decision](adr/0014-run-vitest-node-projects-with-native-node.md) explains why these dependency hits stay out of the Web unit report.

Use the filename without its extension to select a test with `make test-focused`, for example `make test-focused PACKAGE=web ARGS=public-profile-page.dom.test`. Compiled suites use Turbo watch for their `test:watch` scripts so edits rebuild the test files.

The [Vitest lint rules](../packages/biome-test-rules/src/native-vitest-config.ts) require a shared config helper and reject overrides of the module runner setting. In native Node tests, pass fake dependencies through explicit interfaces or replace methods on a dependency object.

The [shared JSON reporter](../packages/vitest-config/src/repo-relative-json.ts) writes repository-relative paths. The merger resolves those paths against its current checkout. The [CI validation job](../.github/workflows/ci.yml) runs `make coverage` and uploads the resulting LCOV report to Codecov.

## Converter maintenance

Vitest uses the stock V8-to-Istanbul converter. Changes to the converter, Vitest or compilation strategy require rerunning the coverage-tools workspace controls and full configured coverage.

## Branch counts

A mixed synchronous and awaited ternary can make V8 report a continuation range that undercounts a following guard. The [shared Biome rule](../packages/biome-test-rules/src/coverage-branches.ts) warns when a variable uses that ternary immediately before an `if` without an `else`. An explicit `else` gives the converter a range for the false path. The shared JSON reporter fails the Vitest run before writing a report with a negative hit count.

The same plugin warns when both arms of a variable initializer use `await` or both use `yield*`. Move the shared operator outside the ternary, as in `await (condition ? read() : load())`, so V8 records a single continuation.

When the reporter finds a negative count, identify the syntax that reproduces it. Search [WallpaperDB issues](https://github.com/rafaeltab/wallpaperdb/issues) and check the [coverage rules in Biome](../packages/biome-test-rules/src/coverage-branches.ts) for that pattern. If either already covers it, follow the existing guidance. If neither does, [file a WallpaperDB issue](agents/issue-tracker.md) with the smallest reproduction you can find and the observed count. Then try equivalent syntax and rerun coverage to verify that the count is correct and the tests still pass.

V8 information-loss cases, such as the yield range of an unadvanced generator, remain known limits. Crashed or forcibly terminated descendants may fail to flush recordings. Browser E2E and mutation execution use their own collection paths.
