# Factory SQLite store adapter

SQLite-backed driven persistence adapters for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting these adapters separates Factory's durable SQLite read/write implementations from pure domain capabilities and external provider adapters so store changes and tests cache independently.

## Capabilities

- **Job and schedule stores (`fileStore`, `fileScheduleStore`, `jobStateDirectory`)**: Persist job journals, revision-checked control state, delivery claims, scheduler reservations, and atomic dependency handback releases.
- **Board projection store (`sqliteBoard`)**: Retains normalized V2 board snapshots, detail versions, bounded atomic change batches, and idempotent command claims and receipts across restart.
- **Observation and checkpoint stores (`sqliteObservations`, `sqliteScheduleObservations`, `sqliteLocalSnapshot`, `sqliteObservationCheckpoints`, `sqliteThreads`)**: Persist GitHub/T3 observations, local snapshots, cursor checkpoints, and thread metadata.
- **Planning stores (`sqliteAttemptStore`, `sqlitePlanningSafety`)**: Persist semantic planning attempts, failure streaks, and safety notices.

## Boundaries and constraints

- Depends only on `@wallpaperdb/factory-capabilities`, `@wallpaperdb/factory-platform`, `drizzle-orm`, `effect`, `zod`, and Node built-ins; it has no dependencies on other Factory adapter packages, `@wallpaperdb/factory-frontend`, or `@wallpaperdb/factory`.
- Uses the Drizzle schema, migrations, and SQLite durability primitives provided by [`@wallpaperdb/factory-platform`](../factory-platform/README.md).
- See [`@wallpaperdb/factory`](../../apps/factory/README.md) and the [Factory V2 interface specification](../../docs/factory-interface-v2.md) for durability guarantees and operational recovery rules.
