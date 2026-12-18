# Backend composition and operations

Scope: backend applications and their supporting packages.

## Configuration and lifecycle

- Composition roots select implementations, compose [Effect Layers](application-and-domain.md#effect-and-dependencies), and own shared lifetimes. Only executable entry points run the process.
- Composition parses configuration once at startup and passes typed values, named for the capability, inward. Application and domain code never read environment variables or global configuration. Biome's `noProcessEnv` rejects `process.env` outside composition roots, startup config, entry points, scripts, and tests. It exempts the `getEnv` and `requireEnv` helpers in [`@wallpaperdb/config`](../../packages/config/src/utils/env-parser.ts), so review their callers against the same rule. Secrets reach only the adapters that need them. Invalid configuration fails startup before the application accepts work.
- Composition roots own the lifecycle of long-lived resources and running tasks; adapters implement their startup and shutdown. If startup fails, release what was acquired. On shutdown, stop taking new work, give in-flight work a bounded time to finish, then attempt every remaining cleanup step even if one fails.
- A timeout must bound the underlying work, not only the caller's wait. Where work can't be cancelled, cap outstanding work and account for late completion before retrying an operation with side effects.

For ambiguous effects spanning independent resources, follow [delivery reliability](distributed-interactions.md#delivery-reliability).

## Observability

- Trace every interaction across driving ports, driven adapters, and durable workflow transitions with OpenTelemetry, propagating trace context across synchronous and asynchronous boundaries. Name spans and structured telemetry in capability language; only adapters add technical details.
- Domain code remains free of observability dependencies. Telemetry must not change application outcomes or expose secrets or unnecessary personal data.
- Driven adapters record each technical failure they translate into an application outcome or typed error, with actionable diagnostic context. Library instrumentation may do this; don't record the same details again. [require-effect-log-error-cause.ts](../../packages/biome-test-rules/src/require-effect-log-error-cause.ts) rejects backend `Effect.logError` calls that log only literal text.
- Emit telemetry only through that mechanism; the telemetry library controls enablement, sampling, and export. Don't add another recording path for when telemetry is disabled.
- Event logs and traces include event identity, correlation, causation, domain identity, consumer identity, delivery attempt, outcome, and duration.
- Alert when a service or dependency is unavailable if that blocks important operations or disables a protective control, even while requests still succeed.
- When changing a metric that dashboards or alerts use, keep it compatible or update those queries, descriptions, and alert conditions in the same change.

For opaque diagnostic causes and application decisions, follow [outcomes and failures](application-and-domain.md#outcomes-and-failures). Public responses follow [adapter disclosure rules](adapters.md#public-http-apis).
