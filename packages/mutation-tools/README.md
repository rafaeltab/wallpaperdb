# Mutation tools

This workspace runs WallpaperDB's advisory mutation tests with Stryker and Vitest. It tests enabled workspaces from source and saves the observed results for developers and CI.

## Capabilities

- Find a short list of surviving mutants in one workspace within a local time budget.
- Run affected workspaces in CI and reuse compatible results in later baseline runs.
- Report survivors, uncovered mutants, and pending work even when a run ends before completion.

The repository's [mutation inventory](../../mutation.inventory.json) defines which workspaces and stages can run. Use the [mutation testing guide](../../docs/coverage.md#mutation-testing) for commands, report paths, and budget limits.
