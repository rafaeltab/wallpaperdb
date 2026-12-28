# Telemetry

Shared OpenTelemetry helpers and bounded OTLP export transport for WallpaperDB backend services, keeping instrumentation conventions consistent without coupling services to database or storage dependencies.

## Core capabilities

- Defines standard OpenTelemetry attribute keys shared across services.
- Wraps active-span propagation, events, attributes, and error recording for synchronous and asynchronous work.
- Provides counter and histogram recording helpers backed by the global OpenTelemetry meter.
- Shuts down a service's SDK within a fixed time and logs a redacted cause when that fails.
- Isolates OTLP HTTP/HTTPS export DNS resolution, socket lifetimes, batch limits, and rate-limited stderr diagnostics from application networking and shutdown paths.

## Ownership boundaries

This package does not initialize or configure OpenTelemetry SDKs. Each service owns its own SDK bootstrap, collector configuration, and sampling policy, and decides when to shut down. See the [observability guidelines](../../docs/coding-standards/composition-and-operations.md#observability) and the [package exports](package.json).
