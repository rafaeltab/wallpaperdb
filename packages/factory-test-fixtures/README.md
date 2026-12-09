# Factory test fixtures

Shared controlled test fixtures, protocol simulators, SQLite durability helpers, and glossary test tags for [`@wallpaperdb/factory`](../../apps/factory/README.md) and its future adapter packages.

## Capabilities

- **Capability contract fixtures**: Re-exports controlled stores and driven-port contract suites from [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md).
- **Controlled external protocol harness (`protocol`, `observedProtocol`, `persistentT3Reads`, `websocketProtocol`)**: Simulates `gh` and `t3` CLI binaries, native MCP authorization files, and observer WebSocket streams in isolated temporary directories without hitting real providers.
- **Process and Git test helpers (`inProcessT3Reads`, `reuseGitAncestry`, `reuseLooseRemoteHeads`, `stopOwnedProcesses`, `sqliteProcessPath`)**: Coordinates subprocess lifecycles, fast Git ancestry/ref helpers, and cross-process SQLite contention tests.
- **Durable-state helpers (`./durable-state`)**: Reads and writes Factory SQLite journal records using filesystem-like helpers for persistence and migration tests.
- **Test classification tags (`./tags`)**: Shares the repository `TESTING_GLOSSARY.md` tag sets across Factory packages.

## Boundaries and constraints

- Depends internally only on [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md) and [`@wallpaperdb/factory-platform`](../factory-platform/README.md); it has zero dependencies on any Factory adapter package or `@wallpaperdb/factory`.
- Test-support library excluded from root coverage aggregation, matching [`@wallpaperdb/test-utils`](../test-utils/README.md).
