# Factory test fixtures

Shared controlled test fixtures, protocol simulators, process helpers, and glossary test tags for [`@wallpaperdb/factory`](../../apps/factory/README.md) and its adapter packages.

## Capabilities

- **Capability contract fixtures**: Re-exports controlled stores and driven-port contract suites from [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md).
- **Controlled external protocol harness (`protocol`, `observedProtocol`, `persistentT3Reads`, `websocketProtocol`)**: Simulates `gh` and `t3` CLI binaries, native MCP authorization files, and observer WebSocket streams in isolated temporary directories without hitting real providers. Each harness also starts a simulated GitHub (`simulatedGitHub`) from [`@wallpaperdb/github-tester`](../github-tester/README.md) that holds the repository and Project the Factory operates on; the controlled `gh` login answers with its token. Whatever a test describes to the controlled `gh` is stated to the simulated GitHub before it answers a read of it, so one description serves both. The simulated GitHub itself judges every write, and the controlled `gh` describes the result from then on. `receivedWrites` lists the writes it received. A test that states its facts to the simulated GitHub itself passes `sdkDriver()` to `protocol`. `sendTo` sends a GitHub operation without a request budget.
- **Loopback guard (`loopback-only`)**: A Vitest setup file that fails any test whose process tries to reach another host, and points Factory processes a test starts at an unused local address unless the test names its simulated GitHub.
- **Process and Git test helpers (`reuseGitAncestry`, `stopOwnedProcesses`, `sqliteProcessPath`)**: Coordinates subprocess lifecycles, fast Git ancestry helpers, and cross-process SQLite contention tests.
- **Test classification tags (`./tags`)**: Shares the repository `TESTING_GLOSSARY.md` tag sets across Factory packages.

## Boundaries and constraints

- Depends internally only on [`@wallpaperdb/factory-capabilities`](../factory-capabilities/README.md), [`@wallpaperdb/factory-platform`](../factory-platform/README.md) and [`@wallpaperdb/github-tester`](../github-tester/README.md); it has zero dependencies on any Factory adapter package or `@wallpaperdb/factory`.
- Test-support library excluded from root coverage aggregation, matching [`@wallpaperdb/test-utils`](../test-utils/README.md).
