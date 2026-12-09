---
name: mutation-testing
description: Capability-scoped mutation testing. Use when running it, reading a mutation report or the pull request's mutation comment, or deciding what to do with surviving or uncovered mutants.
---

# Mutation testing

Mutation testing changes a service's capability code and checks that a [capability test](../../../../docs/coding-standards/application-and-domain.md#testing) notices. The [testing glossary](../../../../TESTING_GLOSSARY.md#mutation-testing) defines the vocabulary, and the [shared setup](../../../../packages/mutation-testing/README.md) says what is mutated and which tests take part.

## Run it

1. `make test-mutation PACKAGE=<service>` evaluates one service and writes `reports/mutation/mutation.json` in that workspace.
2. `make mutation-summary PACKAGE=<service>` lists the surviving and uncovered mutants, each with its line, original code and replacement. Treat an uncovered mutant as a surviving one: no capability test detects either.

The JSON report follows the [mutation testing report schema](https://github.com/stryker-mutator/mutation-testing-elements/tree/master/packages/report-schema) and names the tests that cover each mutant. On a pull request, the mutation comment carries the same summary for the services the change affects.

## Which mutants deserve a test

A mutant deserves a test when a scenario through the capability's driving port, with controlled adapters, detects it by asserting logic: an outcome, a decision or a declared driven-port effect (including events on a declared telemetry port).

The driving port's interface decides what a scenario is, whoever calls it today. An input the port's types accept deserves a test even when every current adapter validates it away first: the capability owns its rules, and a future caller that gets them wrong must be caught. Use the interface as it stands. A mutant that needs a wider type, a new export or another port to be reached stays.

Leave a mutant, with no test, disable comment or exclusion, when it falls in one of these classes:

| Class | The mutant is detected only by |
| --- | --- |
| Equivalent | nothing: the change has no observable effect |
| Excluded by types | an input the port's types reject without a cast |
| Impossible state | a state the capability and its driven ports' contracts never produce, however the port is called, even though a controlled adapter can be set up that way |
| Unstated behaviour | pinning something no requirement states, such as an order of effects within one request, a timing boundary, internal wording (such as Error messages or log annotations) or a format |
| Beyond the driving port | calling code under `capabilities/` directly that only a driven adapter calls |
| Probable defect | asserting behaviour that looks wrong; open an issue for it |

User-facing text that survives is in the wrong file: move it to `messages.ts`.

## Kill a mutant

1. Describe the scenario in the capability's terms, as a test worth keeping without mutation testing. Give each rejection rule its own case with otherwise valid input, so one rule cannot hide another.
2. Tag it with `capabilityTests` from the service's `test/helpers/tags.ts`. Only test files that mention `capabilityTests` or `scope/capability` take part.
3. Compare effects whose order is unstated as a set.
4. Rerun both commands. The mutant is killed and the killed total has not dropped elsewhere.

## Report

Group the mutants left by class, with counts. A large class is a finding about the code or the setup, and the maintainer decides what follows from it.
