# Coverage reporting

Use `make coverage` for the configured unit and integration suites, or select one workspace with `PACKAGE`. The [Makefile](../Makefile) owns command selection. `make ci` runs this same producer after build, lint and type checks. Test-only suites, including Scripts, infra and repository integration checks, remain part of that scope. E2E runs through its existing separate workflow.

`make crap` and `make check-crap CRAP_THRESHOLD=…` obtain fresh coverage through the same producer before analysis. They retain the [CRAP scope, exclusions and tier configuration](../crap.config.mts), strict counter validation and caller lock. `make coverage-summary` reads the most recent aggregate.

The [coverage command](../packages/coverage-runtime/src/command.mts) runs the unit and integration commands declared by each workspace. The [runner](../packages/coverage-runtime/src/vitest.config.mts) selects output locations for test results and coverage reports. Workspace Vitest configurations own test discovery, environments, coverage filters and subprocess collection.

Node services build unbundled JavaScript with TypeScript and run those files in Vitest and child processes. Browser E2E starts the same build for each Node service. The production images may ship bundles with the same entrypoint names. Browser and tooling suites use their existing Vitest environments. Reports are attributed to authored paths, and publication checks that checkout inputs stayed unchanged during collection.

Published `coverage/receipts` retain each selected tier's raw report and source hashes. The [merger](../packages/coverage-runtime/src/receipts.mts) requires every configured tier and verifies checkout and report identity before merging. The [CI shards](../.github/workflows/ci.yml) upload their separate receipts. The aggregate job installs normal dependencies before verifying both shards. Each reported source must be inside the selected workspace. Tier JSON keeps original maps and counters. Raw inputs remain in receipts and attempt directories.

## Converter maintenance

The [pnpm patch](../patches/ast-v8-to-istanbul-1.0.6.patch) repairs qualified awaited-conditional conversion in the locked converter. Normal frozen installation applies it through [patchedDependencies](../pnpm-workspace.yaml). No runtime download or external checkout is required. Changes to the converter, Vitest or compilation strategy require rerunning the coverage-runtime workspace controls and full configured coverage.

## Branch counts

A mixed synchronous and awaited ternary can make V8 report a continuation range that undercounts a following guard. The [shared Biome rule](../packages/biome-test-rules/src/coverage-branches.ts) warns when a variable uses that ternary immediately before an `if` without an `else`. An explicit `else` gives the converter a range for the false path. Negative, malformed or nonfinite counts fail validation.

V8 information-loss cases, such as the yield range of an unadvanced generator, remain known limits. Crashed or forcibly terminated descendants may fail to flush recordings. Browser E2E and mutation execution use their own collection paths.
