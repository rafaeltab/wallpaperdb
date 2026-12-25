# Gateway

Gateway lets visitors discover wallpapers and contributor Profiles through a catalogue built from facts published by their owning services. It owns public search and presentation; the publishing services remain responsible for the underlying records.

## Core capabilities

- Search wallpapers by contributor and the outputs that can be delivered, with [color query ranking](src/graphql/schema.ts) and pagination.
- Retrieve wallpapers with their contributor Profiles and asset URLs.
- Find Profiles by Handle, active alias, or Display name, and resolve earlier Handles to the current Profile address.
- Keep the catalogue up to date as wallpapers, Asset capabilities, colors, and Profiles are published, without allowing replayed events to undo newer state.
- Limit query complexity, visitor cost budgets, and active GraphQL work to protect public discovery.

## Technology choices

OpenSearch supports the catalogue's filtered and ranked searches. Mercurius exposes the catalogue through GraphQL, and Redis coordinates visitor quotas across Gateway replicas.

Read the [domain context](GLOSSARY.md) for ownership and the [projection decision](docs/adr/0001-effect-execution-with-explicit-ports.md) before rebuilding projections or replaying messages. Follow [these steps](docs/projection-versions.md) to replace a projection version.

The [admission decision](docs/adr/0003-weighted-ip-admission-with-bounded-fallback.md) explains quota and overload responses, degraded operation, and required production ingress controls. [Load evidence](docs/admission-load-test.md) records initial limits and the checks required before deployment.

Gateway's [HTTP adapter](src/http/index.ts) registers its live API documentation.
