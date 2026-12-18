# Architecture checker

This workspace enforces the [backend architecture rules](../../docs/coding-standards/project-organization.md) that package exports and Biome can't express. Its `wallpaperdb-check-architecture` command runs from each backend workspace's `lint:architecture` script and from the root `architecture:workspaces` script.

## Core capabilities

- Checks one backend application or shared capability package. It verifies the capability layout, entry points that only re-export by name, contract placement, inward dependencies, adapter isolation, and acyclicity. It reads only that workspace, plus a delegated capabilities package and its adapter packages.
- Checks every workspace together. It finds the backend applications and capability packages that must opt in, and rejects imports that reach into another workspace's internals.

## Constraints

Services don't depend on this workspace. The root installs the command, and Turbo tracks the checker's sources as inputs of the architecture tasks. As a result, editing the checker never changes a service's build or mutation-testing cache key. Make runs the architecture tasks beside `lint`, not as its dependencies, so a source edit in one workspace doesn't invalidate the lint cache of the others.
