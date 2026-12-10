# Factory SQLite store adapter

SQLite-backed driven persistence adapters for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting these adapters separates Factory's durable SQLite read/write implementations from pure domain capabilities and external provider adapters so store changes and tests cache independently.

## Capabilities

- **Job and schedule stores**: Persist job journals, revision-checked control state, delivery claims, scheduler reservations, and atomic dependency handback releases.
- **Board projection store**: Retains normalized V2 board snapshots, detail versions, bounded atomic change batches, and idempotent command claims and receipts across restart.
- **Observation and checkpoint stores**: Persist GitHub and T3 observations, local snapshots, revision-fenced cursor checkpoints, and thread metadata.
- **Planning stores**: Persist semantic planning attempts, failure streaks, and safety notices.

## Boundaries and constraints

- Depends internally only on [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md) and [`@wallpaperdb/factory-platform`](../factory-platform/README.md), with no dependencies on other Factory adapters, frontend assets, or the service entry point.
- Built on the SQLite schema, migrations, and durability primitives provided by [`@wallpaperdb/factory-platform`](../factory-platform/README.md).
- See [`@wallpaperdb/factory`](../../apps/factory/README.md) and the [Factory V2 interface specification](../../docs/factory-interface-v2.md) for durability guarantees and operational recovery rules.
