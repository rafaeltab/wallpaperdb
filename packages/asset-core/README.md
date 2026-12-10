# Asset Core

Shared immutable object-storage address resolution and NATS quarantine planning and replay decoding for WallpaperDB media services, isolating media protocol helpers from non-media services and container test dependencies.

## Core capabilities

- Resolves deterministic, owner-checked object locations for original wallpapers, generated variants, and user profile pictures without allowing an existing identity to be reassigned.
- Plans single-record and chunked-with-manifest quarantine payloads that fit a caller-supplied wire limit while preserving original event identity and metadata.
- Verifies deduplicated quarantine receipts and validates and decodes retained single or chunked records for replay across supported wire formats.

## Ownership boundaries

The [asset reference module](src/assets/index.ts) implements the [immutable asset ownership decision](../../docs/adr/0008-resolve-assets-through-stable-object-layouts.md). The [quarantine module](src/quarantine/index.ts) provides pure wire-format planning, receipt verification, and safe replay decoding using NATS header structures and Zod validation; applications retain ownership of NATS connections, stream retention, retry policy, publication, and acknowledgement. See the [module organization guidelines](../../docs/coding-standards/project-organization.md#module-organization) and the [package exports](package.json).
