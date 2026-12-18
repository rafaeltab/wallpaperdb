# Backend application and domain

Scope: backend capabilities, their application-owned ports, and domain policy.

## Effect and dependencies

- Use Effect for effectful operations, dependency composition, and resource lifecycles. Pure values and calculations stay plain TypeScript.
- Each injected port is an application-owned interface with a colocated `Context.Service` key named `wallpaperdb.<app>.<capability>.<Name>`, such as `wallpaperdb.asset.delivery.AssetDelivery`. Don't use property injection. The [architecture checker](../../packages/architecture-checker/src/application.ts) rejects `Symbol.for(...)` tokens, TSyringe, and `reflect-metadata`, and requires service keys in the contract module.
- Build a port implementation with its key's `.of(...)`, or as a class that `implements` the port when it holds state or several private helpers.
- Build services with Layers. Resolve an implementation's dependencies when the layer is built, not as requirements of port operations.
- Application and domain code don't use global service locators or create or run runtimes. [no-effect-runtime-execution.ts](../../packages/biome-test-rules/src/no-effect-runtime-execution.ts) rejects running effects in capabilities and driven adapters.

## Outcomes and failures

- Return normal decisions, such as absence, validation rejection, quota denial, and no-ops, as values. Use a discriminated union when callers must tell outcomes apart. Don't wrap a value that already states the outcome.
- Technical failures that stop an operation are application-owned tagged errors in Effect's error channel. [no-plain-error.ts](../../packages/biome-test-rules/src/no-plain-error.ts) rejects plain `Error` in capabilities and driven adapters. Violated assumptions stay defects.
- Errors may keep the underlying cause as opaque diagnostic context. Never branch on vendor errors, library validation details, or error-message text.
- Keep a capability's user-facing text, such as rejection messages and display labels, in its `messages.ts`. Messages only insert the values they are given. Choosing a message, plurals, and date and number formatting stay with the caller.

## Ports and transactions

- Add a port only at a real external-effect or technology boundary. Name its operations in the capability's language. Don't expose infrastructure types or another bounded context's types.
- The application declares what commits together, and adapters own transaction mechanics. That work crosses one capability-scoped transactional port: a deep semantic operation, or a scoped unit of work when decisions happen inside the transaction.
- Raw transactions stay out of application code, and transaction-scoped collaborators don't escape their scope. Don't assume separate ports share a transaction, and don't run external effects inside a database transaction.

For work spanning independent resources, follow [delivery reliability](distributed-interactions.md#delivery-reliability).

## Domain policy

- Each capability picks language-only or tactical DDD and applies it consistently. Add entities, value objects, aggregates, repositories, domain services, and other tactical patterns only for a real modeling need.
- Prefer explicit calls and transition results to domain events. Don't hide control flow behind an internal event bus. Event sourcing needs its own architectural decision.
- Domain construction and transitions enforce business invariants. Code past that boundary doesn't revalidate.
- Application and domain policy authorize every protected operation. Authentication mechanisms stay out, and a caller-supplied owner never overrides the authenticated principal.
- Each default and normalization has one owner. Dependent checks use its resolved values instead of copying its rules.
- Bound caller-controlled quantities that drive resource use, at the boundary that owns the work. Defaults and cost estimates are not limits. For example, a capability owns its maximum page size, while a GraphQL adapter owns protocol-specific query limits.
