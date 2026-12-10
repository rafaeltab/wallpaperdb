# Shared infrastructure

Shared connection management for WallpaperDB services, so services can reuse startup, health check, and shutdown lifecycle patterns for external infrastructure while keeping business decisions local.

## Core capabilities

- Manages connection startup, health checks, and graceful shutdown for PostgreSQL, S3-compatible object storage, NATS, Redis, OpenSearch, and OpenTelemetry SDK clients.

A helper belongs here when consumers share its semantics, as described in the [module organization guidelines](../../docs/coding-standards/project-organization.md#module-organization). See the [package exports](package.json) for the available entry points.
