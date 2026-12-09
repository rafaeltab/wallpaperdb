# Factory HTTP contract

Shared V2 HTTP, SSE, and snapshot wire contract for the Factory operations service and its frontend. It isolates the public transport boundary and runnable fake server from Factory backend capabilities, persistence, and UI tooling so backend and frontend builds stay independently cacheable.

## Capabilities

- **Wire types and protocol schemas**: Defines the normalized V2 board snapshot, delta, SSE event, command, receipt, search, item detail, plan detail, problem detail, and execution setting schemas consumed by both [`@wallpaperdb/factory`](../../apps/factory/README.md) and [`@wallpaperdb/factory-frontend`](../factory-frontend/README.md).
- **Shared V2 route transport**: Provides `registerV2Routes` for conditional snapshots, immediate and long-polled changes, replayable SSE streams, paginated issue search, entity-versioned item details, plan details, command submission, and receipt lookup, with hooks for live service routes and unavailable-error classification.
- **Runnable fake server**: Provides `fakeV2Server`, an in-memory V2 transport and sample state machine for frontend development and contract testing without GitHub, T3, or SQLite dependencies.
- **Static asset serving**: Provides `serveAssets` to serve a built frontend shell and immutable hashed JS/CSS assets from an explicit directory URL.

## Boundaries and constraints

- Depends only on Fastify and Zod; it has no dependencies on Factory backend code, Effect, OpenTelemetry, SQLite, React, Vite, or Playwright.
- All fake server state, receipts, and replay history are process-local and reset on restart.
- See the [Factory V2 interface specification](../../docs/factory-interface-v2.md) for wire semantics, cursor resync rules, and command idempotency guarantees.
