# Connections

Shared connection managers and client lifecycle helpers for WallpaperDB backend services, isolating external infrastructure driver dependencies and container-backed connection tests from unrelated workspaces.

## Core capabilities

- Standardizes connection initialization, singleton access, health checking, and graceful shutdown through a shared lifecycle base on the `./base` subpath.
- Creates and manages PostgreSQL (with Drizzle ORM and OpenTelemetry instrumentation), S3-compatible object storage, NATS, Redis, OpenSearch, and OpenTelemetry NodeSDK connections.
- Provides standalone client creation and health check utilities for services that compose their own lifecycle wiring.

## Ownership boundaries

This package owns generic client setup, health probing, and shutdown behavior for external infrastructure drivers. Each service retains ownership of its own database schemas, NATS stream topology, retry policies, and application-level resource composition. See the [module organization guidelines](../../docs/coding-standards/project-organization.md#module-organization) and the [package exports](package.json).
