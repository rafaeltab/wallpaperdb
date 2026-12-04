# Factory public interface v2

The [factory service](../apps/factory/src/http/factory-server.ts) serves the [Project canvas](factory-frontend.md) and the [V2 HTTP contract](../apps/factory/src/http/v2/contract.ts) on its private origin. The isolated fake server supports client development.

## Authority and freshness

The board represents one committed local revision of independently observed sources. It preserves the age and coverage of facts so clients can distinguish an observed absence from a gap in evidence. A failed refresh can leave a complete but dated observation. A publishing transaction cannot make its inputs fresher. Provider collection is separate from the read routes and from execution. The [producer](../apps/factory/src/composition/v2.ts), [refresh scheduler](../apps/factory/src/composition/refresh.ts), and [request budget](../apps/factory/src/adapters/github/request-budget.ts) own that behavior.

The board supplies work identity, placement, attention, readiness and capacity. The canvas owns layout and selection copies. Parent edges group work, prerequisites constrain admission, and advisory plan edges apply only to their proposal. Incidental PR mentions are context. These relationships cannot authorize work. The [board capability](../apps/factory/src/capabilities/board/index.ts) and [stack decision](../apps/factory/docs/adr/0003-linearize-verified-unmerged-prerequisites.md) define how evidence becomes a relationship.

Checks and reviews describe the comparison where they were observed. A matching head with an unverified base can be displayed as head-only evidence. Passing checks alone cannot establish Factory readiness. Unknown evidence about who can advance work must remain visible alongside the count of distinct items requiring human attention.

## Run the fake transports

Use the [frontend development guide](factory-frontend.md#run-with-fake-data) to run the fake server. Its commands, receipts and cursor generation belong to the process lifetime. The fake accepts no real GitHub or T3 operations. See the [standalone entry point](../apps/factory/src/http/v2/demo.ts) and [simulator](../apps/factory/src/http/v2/fake-state.ts).

## HTTP contract

The [route implementation](../apps/factory/src/http/v2/server.ts), [request schemas](../apps/factory/src/http/v2/protocol.ts), and [response types](../apps/factory/src/http/v2/contract.ts) define the HTTP contract. The [HTTP tests](../apps/factory/test/v2-http.unit.test.ts) exercise its request limits and response semantics. The [loopback suite](../apps/factory/test/v2-http.integration.test.ts) exercises streaming, replay and cleanup.

### Snapshot and update protocol

A cursor identifies a projection scope and generation. Apply each complete change batch atomically. Ignore a duplicate of the current cursor and fetch a fresh snapshot after a replay gap or generation mismatch. Polling and event streaming advance the same cursor. A client disconnected from the update transport can retain its last view along with the source freshness it observed. Item details apply only to the version the client requested.

### Commands and uncertainty

An action descriptor is advice at the displayed revision. The owning Factory operation rechecks authorization, capacity and its preconditions before doing work. After a lost response, retain the original UUID and request body for receipt lookup or identical replay. The accepted receipt establishes durable responsibility. It does not establish that a worker started. A completed preview command points to an advisory attempt with its own planning basis.

Reconcile an uncertain outcome with its owning operation before issuing another command. A missing receipt or thread cannot establish that the operation skipped its external side effect. Acknowledging a planning failure and resuming admission are separate actions. See the [planning safety policy](../apps/factory/src/capabilities/plan/safety.ts), [authority decision](../apps/factory/docs/adr/0002-preserve-claims-across-uncertain-external-outcomes.md), and [operator recovery procedure](../apps/factory/OPERATIONS.md#upgrade-and-recovery).

## Compatibility

Evolve closed public unions through a major contract version. The V2 HTTP boundary translates private capability, storage and provider records into public facts. The canvas consumes those facts and leaves execution decisions to Factory.

The [live HTTP contracts](../apps/factory/test/v2-live.integration.test.ts), [composition tests](../apps/factory/test/composition.integration.test.ts), and [GitHub adapter tests](../apps/factory/test/observations-github.integration.test.ts) exercise the production paths.
