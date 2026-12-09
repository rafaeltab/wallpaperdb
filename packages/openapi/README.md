# OpenAPI

Shared Fastify OpenAPI registration, Zod-to-JSON-Schema utilities, common HTTP schemas, and RFC 7807 error classes for WallpaperDB HTTP services, keeping API documentation and error contracts consistent without coupling services to database or container test dependencies.

## Core capabilities

- Registers `@fastify/swagger` and `@fastify/swagger-ui` with shared component schemas, optional security schemes, and multipart upload documentation.
- Converts Zod schemas into OpenAPI-compatible JSON Schema objects for route contracts and documentation.
- Provides shared Zod and JSON Schema definitions for health probes, pagination, resource IDs, and RFC 7807 Problem Details responses.
- Exposes `ProblemDetailsError` and `ApplicationError` subclasses on the `./errors` subpath for structured HTTP error handling without colliding with the schema-inferred `ProblemDetails` type on the root entry point.

## Ownership boundaries

This package relies on Fastify as a peer dependency and does not configure application routes, authentication policies, or domain error mappings. Each service owns its own route schemas, security configuration, and error-to-HTTP translation. See the [module organization guidelines](../../docs/coding-standards/project-organization.md#module-organization) and the [package exports](package.json).
