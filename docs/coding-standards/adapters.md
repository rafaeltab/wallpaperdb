# Backend adapters

Scope: backend driving adapters, driven adapters, and external input/output translation.

## Boundary translation

- Parse external input into application-owned types before it crosses a driving port, and translate local concepts after they cross a driven port. Don't bypass validation with type or non-null assertions. [no-type-assertion.ts](../../packages/biome-test-rules/src/no-type-assertion.ts) and Biome's `noNonNullAssertion` reject them outside tests.
- Translate validation and vendor failures into declared outcomes or application-owned typed errors. Keep library errors only as opaque diagnostic causes.

## Driving adapters

- Depend on inbound ports, not concrete handlers, and run effects at the transport boundary.
- Authenticate callers and pass an application-owned principal inward.
- Translate every declared outcome and typed failure into safe, client-relevant transport behavior. Never expose diagnostic causes.
- Apply security and admission controls to the operation identified by the driving adapter. Alternative external representations that resolve to the same operation must receive the same controls.

## Public HTTP APIs

- REST error bodies and HTTP transport error bodies outside GraphQL responses use RFC 9457 Problem Details with a correct status code and an explicit, stable problem-type URI; [no-about-blank-problem-type.ts](../../packages/biome-test-rules/src/no-about-blank-problem-type.ts) rejects `about:blank`. WallpaperDB-specific types use `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/<type>.md`, whether or not the documentation file exists yet.
- Unexpected defects use the `generic-server` problem type and never expose stack traces, vendor failures, secrets, or implementation details.
- GraphQL errors, including syntax and validation failures returned with an HTTP error status, keep GraphQL's response format: the required `errors`, applicable `data`, and application metadata in `extensions`. The same disclosure rules apply.
- HTTP and GraphQL schemas are adapter contracts, separate from application and domain types. Until WallpaperDB has external consumers, a breaking change updates the contract and all its usages together. Don't add versioning.

## Persistence adapters

- Reinforce domain invariants susceptible to concurrent or external writes with native persistence constraints. Translate constraint failures into application outcomes and use optimistic concurrency where mutable state could otherwise be silently overwritten. Complex domain policy does not belong in database triggers or procedures.

Committing a state change with an event also requires [delivery reliability](distributed-interactions.md#delivery-reliability).
