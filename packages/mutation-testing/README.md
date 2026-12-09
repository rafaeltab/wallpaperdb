# Mutation testing

Shared setup for capability-scoped mutation testing. Every service that joins runs the same Stryker and Vitest settings, so a surviving mutant means the same thing in each service: no capability test detects that change to a capability decision.

## Core capabilities

- Mutates a service's capability code and lets only tests tagged `scope/capability` decide each verdict. Adapter, HTTP and startup tests cannot hide a gap in the capability tests.
- Skips names, which are not behaviour for a capability test to assert: span names, log message text, metric names and descriptions, and service keys. The [name ignorer](src/name-ignorer.ts) skips only the literal, so the rest of the call stays mutated.
- Leaves each capability's `messages.ts` unmutated, so user-facing wording is never a surviving mutant. A [lint rule](../biome-test-rules/src/capability-messages.ts) keeps user-facing text in those files.
- Runs compiled tests natively from `dist/mutation`, as ordinary Node tests run from their compiled output. [ADR 0016](../../docs/adr/0016-run-mutation-tests-on-compiled-output.md) records why.
- Writes each service's JSON and HTML report to `reports/mutation/` in that service.
- On a pull request, the [mutation testing job](../../.github/workflows/ci.yml) evaluates the services the change affects and restores the others from the Turbo cache. One comment, updated on each push, [summarizes](../../scripts/mutation-summary.ts) the affected services' surviving and uncovered mutants.

A service joins with a [Stryker config](../../apps/user/stryker.config.mjs) that re-exports the [shared options](src/stryker.ts), a [mutation Vitest config](../../apps/user/vitest.mutation.config.ts) that narrows its ordinary one, and a `test:mutation` [package script](../../apps/user/package.json). $mutation-testing covers running it, listing surviving and uncovered mutants, and deciding which deserve a test.

## Constraints

- Vitest's configuration selects the tests. Stryker's `testFiles` option activates mutants in module-level code after the module was imported, so they survive tests that detect them.
- Only test files under `test/` that mention `capabilityTests` from the service's `test/helpers/tags.ts`, or the `scope/capability` tag itself, take part. A capability test tagged any other way kills nothing, and its mutants are reported as surviving or uncovered. Untagged files stay out because each one would slow every mutant in module-level code, and one that throws on import would decide a verdict.
- `mutationVitestConfig` strips `projects` (including project-level `globalSetup`) and replaces them with the capability test files. Capability tests run with controlled adapters and do not rely on project-level container setup.
- Stryker and its Vitest runner are dependencies of each service, not of this package, so the runner loads the same Vitest installation as the service's tests.
- A run in which no selected test reaches any mutated file reports every mutant as surviving instead of uncovered, until Stryker includes its [empty-coverage fix](https://github.com/stryker-mutator/stryker-js/pull/6275).
