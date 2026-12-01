# Coverage runtime

Private tooling for reading and publishing Istanbul coverage reports.

It validates portable report paths and coverage counters, normalizes the source locations emitted by Vitest, and provides the merge and report functions used by the shared coverage command. Workspace tasks and CI use the same functions. See the [coverage guide](../../docs/coverage.md).
