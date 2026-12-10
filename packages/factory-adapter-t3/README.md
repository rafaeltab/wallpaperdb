# Factory T3 adapter

T3 Code execution, semantic planning, restack, CI repair, observation, runtime discovery, and MCP session driven adapters for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting this adapter isolates T3 CLI/WebSocket protocol translation and credential lifecycle management from pure domain capabilities, SQLite stores, GitHub, and Git adapters so T3 edits leave unrelated workspaces cached.

## Capabilities

- **Execution, restack, and CI repair**: Launches and resumes T3 threads across Factory stages, validates structured agent responses and comparison proofs, and detects inactivity, pending questions, and provider usage limits.
- **Semantic planner**: Sends planning requests, persists planner claim records through [`@wallpaperdb/factory-platform`](../factory-platform/README.md), validates action plans, and supports attested reconciliation of rejected launches.
- **Metadata and live observations**: Reads thread metadata via MCP, streams live WebSocket subscriptions with checkpointed replay, and surfaces unknown authority rather than guessing.
- **Runtime, permissions, and credentials**: Discovers installed T3 runtime binaries, probes orchestration permissions, and manages renewable MCP and observer credentials.

## Boundaries and constraints

- Depends internally only on [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md) and [`@wallpaperdb/factory-platform`](../factory-platform/README.md), with no dependencies on other Factory adapters, frontend assets, or the service entry point.
- Communicates with T3 over local CLI subprocesses and authenticated `ws` WebSocket connections without importing SQLite store implementations directly (accepting `ObservationCheckpoints` through the observe port).
- See [`@wallpaperdb/factory`](../../apps/factory/README.md) and the [Factory host operations guide](../../apps/factory/OPERATIONS.md) for credential security, usage-limit handling, and reconciliation rules.
