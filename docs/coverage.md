# Coverage reporting

Use `make coverage` for the configured unit and integration suites, or select one workspace with `PACKAGE`. The [Makefile](../Makefile) owns command selection. `make ci` runs this same producer after build, lint and type checks. Test-only suites, including Scripts, infra and repository integration checks, remain part of that scope. E2E runs through its existing separate workflow.

`make crap` and `make check-crap CRAP_THRESHOLD=…` obtain fresh coverage through the same producer before analysis. They retain the [CRAP scope, exclusions and tier configuration](../crap.config.mts), strict counter validation and caller lock. `make coverage-summary` reads the most recent aggregate.

The [coverage command](../packages/coverage-runtime/src/command.mts) runs the unit and integration commands declared by each workspace. The [runner](../packages/coverage-runtime/src/vitest.config.mts) selects output locations for test results and coverage reports. Workspace Vitest configurations own test discovery, environments, coverage filters and subprocess collection.

Node services build unbundled JavaScript with TypeScript and run those files in Vitest and child processes. Browser E2E starts the same build for each Node service. The production images may ship bundles with the same entrypoint names. Browser and tooling suites use their existing Vitest environments. Reports are attributed to authored paths, and publication checks that checkout inputs stayed unchanged during collection.

Published `coverage/receipts` retain each selected tier's original report, audited report, audit entries and source hashes. The [merger](../packages/coverage-runtime/src/receipts.mts) requires every configured tier, verifies checkout and report identity, and reproduces the audit before merging. The [CI shards](../.github/workflows/ci.yml) upload their separate receipts; the aggregate job installs normal dependencies before verifying both shards. Generated native mock plumbing retains its own source bytes and counters in receipts. Application totals use the original sources, so executing a proxy cannot credit an unexecuted original body. Unrelated sources outside the selected workspace fail. Tier JSON keeps original maps and counters except for the explicitly approved estimated arms below. Raw inputs remain in receipts and attempt directories.

## Converter maintenance

The [pnpm patch](../patches/ast-v8-to-istanbul-1.0.6.patch) repairs qualified awaited-conditional conversion in the locked converter. Normal frozen installation applies it through [patchedDependencies](../pnpm-workspace.yaml). No runtime download or external checkout is required. Changes to the converter, Vitest or compilation strategy require rerunning the coverage-runtime workspace controls and full configured coverage.

## Estimated covered decisions

The [audit policy](../scripts/coverage-policy.mts) permits only two pinned Factory decision families, the retained join-plan publication guard and planner completion cleanup guard. A negative inferred implicit-false count can publish boolean `1` when the exact source hash and statement locations match, the true body agrees with its measured count, and the following statement supports a positive difference. Planner also requires agreement with the final return measurement. This is an estimated covered indicator, not an exact execution frequency.

Missing, ambiguous or contradictory supporting evidence publishes audited `0`. Other negative, malformed or nonfinite counts fail. Measured nonnegative counts, raw reports, statement/function counters, maps, source inventory and branch denominators remain unchanged. JSON, LCOV and HTML use the same audited result; the summary distinguishes estimates from conservative zero fallbacks. V8 information-loss cases, such as the yield range of an unadvanced generator, remain known limits. Crashed or forcibly terminated descendants may not flush recordings. Browser E2E and mutation execution keep their existing collection paths.
