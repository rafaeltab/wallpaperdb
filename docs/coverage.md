# Coverage reporting

## Commands

- `make coverage PACKAGE=gateway` runs a workspace's unit and integration tests and writes its report to `apps/gateway/coverage/workspace/`.
- `make coverage` merges every workspace report into `coverage/`. CI uploads its LCOV report to Codecov.
- `make crap PACKAGE=gateway` scores the workspace's `src/` functions and writes `coverage/crap.tsv` in the workspace.
- `make check-crap` fails when a function scores above 12. CI runs it for every workspace. Pass `CRAP_THRESHOLD=…` to try another limit locally.
- `make test-focused PACKAGE=web ARGS=apps/web/test/App.dom.test.tsx` runs one test file without coverage. Add `--coverage` to `ARGS` to collect it.

A workspace takes part in coverage when it has a `coverage` script. Browser E2E reports no coverage.

The [CRAP configuration](../packages/coverage-tools/src/crap.config.mts) sets source exclusions.

## Build paths

Vitest runs Node and jsdom projects with [native Node](adr/0014-run-vitest-node-projects-with-native-node.md), on the unbundled build with source maps. In those tests, pass fakes through explicit interfaces or replace methods on a dependency object. Web is the exception. It uses the Vite module runner.

A workspace report includes hits on its dependencies. For example, Gateway's tests add Core coverage to the repository report. CRAP reads only the workspace's own report.

After changing Vitest, the V8-to-Istanbul converter, or how code compiles, rerun the coverage-tools tests and `make coverage`.

## Negative branch counts

V8 can undercount the guard after a ternary that mixes synchronous and awaited arms. The [coverage branch lint rule](../packages/biome-test-rules/src/coverage-branches.ts) warns about the known patterns. The shared JSON reporter fails the run when it finds a negative hit count.

When that happens:

1. Find the syntax that reproduces it.
2. Search [WallpaperDB issues](https://github.com/rafaeltab/wallpaperdb/issues) and the lint rule for that pattern. If either covers it, follow that guidance.
3. Otherwise, [file an issue](agents/issue-tracker.md) with the smallest reproduction and the observed count.
4. Rewrite the code with equivalent syntax. Rerun coverage to confirm the count is correct and the tests pass.
