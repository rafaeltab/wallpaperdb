# Factory T3 adapter

T3 Code execution, semantic planning, restack, CI repair, observation, runtime discovery, and MCP session driven adapters for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting this adapter isolates T3 CLI/WebSocket protocol translation and credential lifecycle management from pure domain capabilities, SQLite stores, GitHub, and Git adapters so T3 edits leave unrelated workspaces cached.

## Capabilities

- **Execution, restack, and CI repair (`t3Execution`, `t3ExecutionConfiguration`, `t3Restacker`, `t3RebaseResolver`, `t3CiRepair`)**: Launches and resumes T3 threads across Factory stages, validates structured agent responses and comparison proofs, and detects inactivity, questions, and provider usage limits.
- **Semantic planner (`t3Planner`, `plannerState`, `reconcileRejectedPlanner`)**: Sends planning requests, persists planner claim records through `@wallpaperdb/factory-platform`, validates action plans, and supports attested reconciliation of rejected launches.
- **Metadata and live observations (`t3Metadata`, `t3Observations`, `t3Subscription`, `t3ReadRpc`)**: Reads thread metadata via MCP, streams live WebSocket subscriptions with checkpointed replay, and reports `ObservationUnknown` when authority cannot be verified.
- **Runtime, permissions, and credentials (`t3Runtime`, `t3PermissionObservations`, `managedMcpAuthorization`, `fileMcpAuthorization`, `t3McpSessionIssuer`, `t3ObserverCredential`)**: Discovers installed T3 runtime binaries, probes orchestration permissions, and manages renewable MCP and observer credentials.

## Boundaries and constraints

- Depends only on `@wallpaperdb/factory-capabilities`, `@wallpaperdb/factory-platform`, `effect`, `ws`, `zod`, and Node built-ins; it has no dependencies on other Factory adapter packages, `@wallpaperdb/factory-frontend`, or `@wallpaperdb/factory`.
- Communicates with T3 over local CLI subprocesses and authenticated WebSocket connections without importing SQLite store implementations directly (accepting `ObservationCheckpoints` via port interfaces).
- See [`@wallpaperdb/factory`](../../apps/factory/README.md) and the [Factory host operations guide](../../apps/factory/OPERATIONS.md) for credential security, usage-limit handling, and reconciliation rules.
