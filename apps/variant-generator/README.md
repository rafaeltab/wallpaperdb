# Variant generator

Variant Generator creates lower-resolution renditions of uploaded wallpapers so clients can retrieve images suited to their devices. It preserves the immutable original and announces stored variants for Asset to deliver.

## Core capabilities

- Selects smaller resolution presets for standard, ultrawide, and phone aspect ratios, without enlarging images.
- Preserves image proportions and the supported source format while applying configured encoding quality.
- Announces exact encoded dimensions for new renditions while keeping preset-based asset and event identities stable.
- Stores and announces each variant before treating it as complete.
- Continues other presets after an individual failure, then retries incomplete batches while preserving already stored variants and their recorded metadata.
- Skips videos and images without applicable presets, and quarantines requests that cannot complete after retries with their original bytes and CloudEvent metadata.

Sharp resizes and encodes images in an isolated process so deadlines and shutdown can stop native work. Object storage holds the originals and variants; NATS JetStream retains generation requests and variant announcements.

See the [domain context](GLOSSARY.md) and [replay decision](docs/adr/0001-replay-safe-variant-generation.md).

## Test isolation

Tests carry [glossary tags](../../TESTING_GLOSSARY.md) from the [local classifications](test/helpers/tags.ts); package scripts select unit and integration tests by `boundary/*` tag rather than file name. The [test configuration](vitest.config.ts) runs suites that start Testcontainers from `test/containers/` serially and all other suites on two workers; keep new scenarios in the directory matching their resource needs. Preserve per-file isolation because SDK patches and telemetry globals cannot safely reuse modules across files. Cancellation delays and collector stalls exercise real cleanup; virtual deadlines do not replace those stimuli or native kill/reap assertions.
