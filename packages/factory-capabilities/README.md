# Factory capabilities

Pure domain capabilities, port contracts, and controlled port-contract test suites for [`@wallpaperdb/factory`](../../apps/factory/README.md). Extracting these capabilities isolates Factory's application decisions from SQLite persistence, HTTP transport, provider adapters, and frontend tooling so domain builds and unit tests remain independently cacheable.

## Capabilities

- **Admission (`./admission`)**: Evaluates issue eligibility, synced prerequisite proof, and WallpaperDB Project status verdicts.
- **Board (`./board`)**: Projects normalized V2 board snapshots, deltas, activity telemetry, planning notices, search results, item details, and idempotent command receipts.
- **Job (`./job`)**: Owns job execution lifecycles, logical delivery ordering, stage transitions, reconciliation budgets, dependency handback, manual repair, retries, execution settings, and CI watchdogs.
- **Observe (`./observe`)**: Orders GitHub, T3, and job observations, buffers routine updates, and maintains reporting continuity.
- **Plan (`./plan`)**: Coordinates semantic planning attempts, planning safety streaks and notices, action-plan scheduling, and CI repair dispatch.
- **Rebase (`./rebase`)**: Evaluates managed rebase plans, commit history comparisons, and prerequisite check carry-over.
- **Restack (`./restack`)**: Declares directed restack contracts over job bindings.
- **Controlled test fixtures (`./testing`)**: Exports in-memory controlled stores and reusable driven-port contract suites for adapter packages.

## Boundaries and constraints

- Depends at runtime only on `effect` and Node built-ins; it has zero dependencies on SQLite, Drizzle, Fastify, WebSockets, Playwright, React, Vite, Zod, or other `@wallpaperdb/*` workspaces.
- Enforces capability isolation, explicit named entry exports, inward-only dependencies, and acyclicity through `lint:architecture` and `quality.config.json`.
- See [`@wallpaperdb/factory`](../../apps/factory/README.md) and the [Factory V2 interface specification](../../docs/factory-interface-v2.md) for service-level workflows and operational decisions.
