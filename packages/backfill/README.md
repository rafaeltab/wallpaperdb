# Backfill

Shared internal snapshot backfill contract and route helper for projections such as Gateway's Catalogue. See [the contract](src/contract.ts), [the route registration](src/route.ts), and [ADR 0019](../../docs/adr/0019-backfill-projections-from-owner-snapshots.md).

## Core capabilities

- Gives every owning service the same internal route, service authentication, page order, and response validation.
- Validates pages produced by owners and read by projections.
