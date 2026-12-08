# Mutation testing

Shared setup for capability-scoped mutation testing. Every service that joins runs the same Stryker and Vitest settings, so a surviving mutant means the same thing in each service: no capability test detects that change to a capability decision.

## Core capabilities

- Mutates a service's capability code and lets only tests tagged `scope/capability` decide each verdict. Adapter, HTTP and startup tests cannot hide a gap in the capability tests.
- Runs the tests on compiled output, like ordinary Node tests. [ADR 0016](../../docs/adr/0016-run-mutation-tests-on-compiled-output.md) records why.
- Writes each service's JSON and HTML report to `reports/mutation/` in that service.

A service joins with a [Stryker config](../../apps/user/stryker.config.mjs) that re-exports the [shared options](src/stryker.ts), a [mutation Vitest config](../../apps/user/vitest.mutation.config.ts) that lists the test files holding its capability tests, and a `test:mutation` [package script](../../apps/user/package.json). $testing covers running it and handling surviving mutants.

## Constraints

- Vitest's configuration selects the tests. Stryker's `testFiles` option activates mutants in module-level code after the module was imported, so they survive tests that detect them.
- A capability test in a file missing from the service's list kills nothing. Its mutants are reported as surviving or uncovered. The list keeps untagged files out of the run: each one would slow every mutant in module-level code, and one that throws on import would decide a verdict.
- Stryker and its Vitest runner are dependencies of each service, not of this package, so the runner loads the same Vitest installation as the service's tests.
- A run in which no selected test reaches any mutated file reports every mutant as surviving instead of uncovered, until Stryker includes its [empty-coverage fix](https://github.com/stryker-mutator/stryker-js/pull/6275).
