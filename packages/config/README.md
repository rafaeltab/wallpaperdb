# Config

Shared configuration validation, service health aggregation, and injectable timer utilities for WallpaperDB services, keeping operational primitives consistent without pulling in database clients or container test dependencies.

## Core capabilities

- Validates shared infrastructure configuration with composable Zod schemas and environment parsing helpers.
- Aggregates dependency checks into health, readiness, and liveness probe payloads and HTTP status codes on the `./health` subpath.
- Provides an injectable timer abstraction with a synthetic clock on the `./timer` subpath so tests can advance scheduled work without freezing real infrastructure drivers.

## Ownership boundaries

This package holds pure operational primitives backed only by Zod; it does not read process environments on import, manage live connections, or define service-specific configuration keys. Each service composes its own config schema, registers its own health checks, and wires its own runtime lifecycle. See the [module organization guidelines](../../docs/coding-standards/project-organization.md#module-organization) and the [package exports](package.json).
