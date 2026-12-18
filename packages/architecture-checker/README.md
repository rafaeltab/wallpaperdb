# Architecture checker

This workspace enforces the [backend architecture rules](../../docs/coding-standards/project-organization.md) that package exports and Biome can't express. Each backend workspace's `lint:architecture` script and the root `architecture:workspaces` script run it.

## Core capabilities

- Checks one backend application or shared capability package. It verifies the capability layout, entry points that only re-export by name, contract placement, inward dependencies, adapter isolation, and acyclicity. It reads only that workspace, plus a delegated capabilities package and its adapter packages.
- Checks every workspace together. It finds the backend applications and capability packages that must opt in, and rejects imports that reach into another workspace's internals.

## Constraints

No workspace depends on this one, and the root doesn't either. Turbo hashes the files of a workspace's dependencies into its cache key, and the root's dependencies into every cache key. Workspaces run the checker through `pnpm --filter` instead, and Turbo tracks the checker's sources as inputs of the architecture tasks only. Make runs those tasks beside `lint`, not as its dependencies, so a source edit in one workspace doesn't invalidate the lint cache of the others.
