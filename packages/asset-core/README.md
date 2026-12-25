# Asset Core

Shared NATS quarantine planning and replay decoding for WallpaperDB media services, isolating media protocol helpers from non-media services and container test dependencies.

## Core capabilities

- Plans single-record and chunked-with-manifest quarantine payloads that fit a caller-supplied wire limit while preserving original event identity and metadata.
- Verifies deduplicated quarantine receipts and validates and decodes retained single or chunked records for replay across supported wire formats.

## Ownership boundaries

The [quarantine module](src/quarantine/index.ts) provides pure wire-format planning, receipt verification, and safe replay decoding using NATS header structures and Zod validation; applications retain ownership of NATS connections, stream retention, retry policy, publication, and acknowledgement. See the [module organization guidelines](../../docs/coding-standards/project-organization.md#module-organization) and the [package exports](package.json).
