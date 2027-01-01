---
name: testing
description: How to choose, write, and run tests. Use before writing or changing tests, when fixing a defect, or when tests won't run.
---

# Testing

The [testing glossary](../../../../TESTING_GLOSSARY.md) defines the scopes, boundaries, and tags. Make targets such as `test-unit` select workspace scripts. They don't set a test's boundary.

## Choose a scope

1. Pick the narrowest scope that owns the behaviour. Repeat a scenario in a wider scope only for a risk that scope adds.
2. Use the browser runtime only for behaviour that needs real focus, measurement, or animation.

## Every test

1. Make each assertion tell the right outcome from a plausible wrong one. Derive expected values from requirements or independent examples, not from the production calculation. Add round trips to independent encode and decode examples, not in place of them.
2. Test through public interfaces. Don't test private methods, and don't check a result through a side channel, such as querying the database instead of calling the interface.
3. Test one behaviour per test, and name the test after what it verifies, not how. Keep the important inputs and expected outcomes in the test, not in helpers.
4. Make tests deterministic, independently runnable, and parallel-safe. Control nondeterministic inputs. Isolate data and state. Wait for an observable condition with a deadline, not a fixed sleep. `noTestSetTimeout` rejects `setTimeout` sleeps; suppress it only for timer, deadline, or watchdog behaviour under test, process-kill grace deadlines, deliberate latency, standalone child CLI fixtures, or real-clock polling under fake timers.
5. Put tags that a whole suite shares on the suite.

## By scope

- **Capability tests:** Prefer controlled driven adapters over mocks, and use mocks sparingly. Assert observable port effects. Assert an interaction only when the port contract specifies it.
- **Capability and driven adapter tests:** For a stateful port, run the same contract cases against the controlled and the production adapter. Keep those cases with the capability's tests. Give each adapter its own state, and check effects through public interfaces. Keep production-only failure checks in the driven adapter tests.
- **Driving adapter tests:** Cover each declared outcome and typed failure. Use the unit boundary unless the contract needs real transport or infrastructure.
- **Journey tests:** Keep them to a few crucial flows. The [browser workspace README](../../../../apps/web-e2e/README.md) covers setup.

## By subject

- **Telemetry:** Test that it works, not individual traces or logs. Metric tests are optional.
- **Repository tooling:** Don't copy large parts of the repository into a test workspace, such as every workspace's config. Give the tool the smallest fixture that shows the behaviour. This holds even when an issue or spec asks for it. Make an exception only when the user tells you directly that they accept the cost. Tests that run Turbo on fixtures use [`isolatedTurboEnvironment`](../../../../scripts/lib/turbo-environment.ts), with `--log-order=stream` when they read task log lines.
- **Complex frontend editors:** In component or UI composition tests, cover dirty-draft preservation, captured confirmations, competing commands, navigation, and session replacement.

## Fix a defect

1. Write a failing test that reproduces the defect before you change the code.
2. When the fix adds a restriction, also test a closely related valid case that must keep working. If the restriction rejects a supported caller, fix the restriction, not the caller.

## Flaky tests

- Fix a test that your change made flaky in that same change.
- Don't hide flakiness with retries.
- Raise a timeout only as a last resort, and only when the user agrees after seeing how long the step takes in your measurements.
- Quarantine a flaky test only with an issue that tracks its repair. Remove `status/quarantined` once the repair is verified. Remove `status/flaky` once the evidence shows the test is stable.

To repair a tracked flaky test:

1. Reproduce the failure before you change anything. If it never fails, try again under CPU load. If it still never fails, check whether another change already fixed it.
   - **Vitest test:** Run `make test-repeat PACKAGE=<workspace> RUNS=<n> ARGS='<file or filter>'`. `BURNERS=<n>` adds CPU load. If the test is quarantined, add `--tags-filter=status/quarantined` to `ARGS`.
   - **Journey test:** Run `make test-e2e PACKAGE=web-e2e ARGS='<spec> --repeat-each=<n>'`.
2. Fix the cause, and check sibling tests for the same cause.
3. If you changed the test or its helpers, temporarily put back the defect the test was written to catch, and check that it fails.
4. Prove the fix. A few green runs prove nothing.
   - **Vitest test:** Get the verdict `PROVEN` from `make test-repeat`. Set `BASE` to a commit that has the flakiness but not the fix, such as `HEAD` while the fix is uncommitted. Keep `status/quarantined` on until then.
   - **Journey test:** Choose `n` first, and use the same `n` and CPU load with and without the fix. Without it, at least 10 runs must independently fail with the tracked error. With it, every run must pass. Count all runs, and never rerun only one side.
5. If you can't reproduce the failure under load, or the proof would take more than two hours, don't call the flake fixed. Report your commands, the failed and total runs with and without the fix, and your evidence for the cause. You may propose the fix, labelled as unproven. Leave the issue open and the tags in place.

Load $fix-flaky-test for diagnosis, stress recipes, and quarantine rules.

## Run tests

- Run selected tests with `make test-focused PACKAGE=<workspace> ARGS='<file or filter>'`.
- Run the tests that produce coverage before `make coverage-summary`.
- Local `make ci` skips E2E tests. Run them with `make test-e2e`. It starts the browser stack and its dependencies, so don't start them yourself.

## Container failures

- Integration and E2E suites start their own containers. Make sure Docker is running.
- Use the endpoints the tester supplies. Host test code needs the published host address and mapped port. A service on the test Docker network needs the network alias and internal port.
- Await tester setup before using resources, and await cleanup. When teardown hangs, look for live clients, consumers, and application lifetimes before you raise timeouts.
- When you diagnose resource exhaustion, run container tests serially. More concurrency or retries can hide the cause.
- For the builder API, read the [test-utils source](../../../../packages/test-utils/src/) and existing test setups.
