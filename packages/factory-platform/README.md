# Factory platform

Shared SQLite persistence platform, Drizzle schema and migrations, process runner, execution-cycle lock, and durable record schemas for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting this platform layer keeps Factory's durable state foundation independently buildable and testable from provider adapters, HTTP routes, and frontend assets.

## Capabilities

- **Durable SQLite state (`stateConnection`, `initializeState`, `publisher`)**: Opens SQLite with `DELETE` journaling and `EXTRA` synchronization, runs Drizzle migrations across development, test, and packaged release layouts, imports legacy format-1 JSON journals atomically, and guards against nested or symlinked state roots.
- **Drizzle schema and migrations (`./drizzle`)**: Owns the relational SQLite tables for workflow records, planning attempts, observations, checkpoints, V2 board state and commands, GitHub request budgets, and planning safety notices, and exports `./drizzle` for packaged release assembly.
- **Durable record and action schemas**: Validates persisted job intents, stages, waits, controls, schedules, planner records, and proposed actions with Zod, re-exporting execution settings schemas from [`@wallpaperdb/factory-http-contract`](../factory-http-contract/README.md).
- **Subprocess execution and cycle locking (`command`, `acquireCycle`)**: Runs bounded external commands with stdin and cancellation support, and coordinates kernel-backed `flock` ownership for execution cycles.

## Boundaries and constraints

- Depends internally only on [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md) and [`@wallpaperdb/factory-http-contract`](../factory-http-contract/README.md); it has no dependencies on Factory adapters, HTTP composition, or frontend tooling.
- See the [SQLite storage decision](../../apps/factory/docs/adr/0004-persist-execution-authority-in-sqlite.md) and [Factory operations guide](../../apps/factory/OPERATIONS.md) for upgrade, migration, and rollback procedures.
