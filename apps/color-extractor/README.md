# Color extractor

Color Extractor measures still images so users can discover wallpapers by color. It reads immutable originals accepted by Ingestor and the first Default Source of each Wallpaper Asset, and publishes the complete measurements for consumers to calculate their own search utilities.

## Core capabilities

- Measures overlapping color anchors at five match-quality cutoffs and preserves named visual properties from the [selected method](../../docs/research/color-querying/METHOD.md).
- Processes still-image uploads automatically and skips videos. Transparency composites onto black, including fully transparent originals.
- Resolves producer-owned originals through immutable asset references while retaining support for historical upload events.
- Publishes extracted colors durably before marking an upload as processed.
- Retries failed extraction or publication and retains invalid or repeatedly failing messages with their original bytes and CloudEvent metadata for investigation and replay.

Sharp decodes and resamples images in an isolated process so deadlines and shutdown can stop native image work. Complete measurement bytes travel inline in retained NATS JetStream events, allowing replay without rereading the original. The [event contract](../../packages/events/src/schemas/wallpaper-colors-extracted.ts) binds measurements to their original image hash and frozen descriptor definition. PostgreSQL keeps the measurements of each Asset's first Default Source after Asset removes its bytes. Gateway owns utility calculation and search ranking.

See the [domain context](GLOSSARY.md) and the decisions on [decoding isolation](docs/adr/0001-isolate-native-image-decoding.md) and [reading Sources from Asset](docs/adr/0002-read-first-default-sources-from-asset.md).

## Recover a quarantined Source

1. Take `sequence` from the `color-analysis-quarantine` notification.
2. Fix the cause. Recovery measures the same Source, so its bytes must be available from Asset again.
3. Run `make run PACKAGE=color-extractor SCRIPT=operator ARGS='recover --sequence <sequence>'`.

## Test isolation

Tests carry [glossary tags](../../TESTING_GLOSSARY.md) from the [local classifications](test/helpers/tags.ts); package scripts select unit and integration tests by `boundary/*` tag rather than file name. Native decoding, brokers, object storage, listening sockets, and telemetry collectors are infrastructure, so those tests use the integration boundary. The [test configuration](vitest.config.ts) isolates every file because telemetry SDK instrumentation patches modules. Tests must still restore globals and environment variables.
