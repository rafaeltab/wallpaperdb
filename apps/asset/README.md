# Asset

Asset owns stable Assets and their immutable Sources. Applications create empty owned Assets through protected durable commands. Authenticated Owners discover admission policy, prepare private candidates, accept the first Source and read its exact original bytes. The existing wallpaper and Profile picture delivery catalog remains alongside this lifecycle while its integrations are rebuilt.

Read the [domain context](GLOSSARY.md), [delivery decision](docs/adr/0001-replay-safe-delivery-catalog.md) and [storage ownership decision](../../docs/adr/0012-own-stable-assets-and-immutable-sources-in-media.md) before changing delivery or replaying events.

## Core capabilities

- Keep Source admission separate from accepted membership. First acceptance atomically records the Default Source, revisions and the Creating application's confirmation.
- Preserve encoded originals and their verified geometry and format. Wallpapers admit SDR JPEG, PNG and WebP; Profile pictures are square SDR WebP, including animation, or still HDR AVIF.
- Crop an HDR Profile picture from a private temporary upload, and keep only the crop.
- Inspect each accepted Source in the background for range, color primaries, depth and alpha. Unknown facts stay explicit.
- Answer byte-free reads of an Asset's capability snapshot and its Default Source's facts and readiness.
- Serve exact Source bytes and qualified SDR resizes and conversions to JPEG, PNG, WebP, AVIF and GIF at the stable [Asset URL](src/http/renditions.ts), using the shared [Rendition request](src/capabilities/sources/rendition-request.ts). Pending or incomplete Sources serve only their original. Animations stay animated in WebP and GIF. Delivery never stores on-request output.
- Deliver catalog wallpapers resized with contain, cover or fill, using a pre-generated variant when one exists.
- Serve current Profile pictures only after User confirms the picture is still public. Clients may keep cached copies after that changes.

## Authority and recovery

The [author routes](src/http/sources.ts) define the Owner interface; the [authority parser](src/authority.ts) defines trusted configuration.

The [development authority setup](scripts/development-authority.ts) keeps existing credentials, permissions and origins. Pass `--authorized-origin` to add a browser origin. After changing a trusted policy file, activate it with the [operator script](scripts/operator.ts) before restarting. Admission changes apply only to future acceptance.

Only the Creating application can delete a whole Asset. Credential rotation must keep its identity.

Exhausted Source confirmations, cleanup and inspection wait for an operator to recover them with the [operator script](scripts/operator.ts). No Owner route can recover them.

## Processing and storage limits

Sharp runs inspection, rendition, materialization and legacy delivery work in child processes, so cancellation and deadlines can stop native work. Each Asset service process has one limiter that keeps capacity for foreground intake and delivery. Its limits apply per process, so every replica adds its own. The Color Extractor runs outside this limiter.

Default limits come from measurements on maximum admitted inputs: [inspection](scripts/measure-inspection.ts), [renditions](scripts/measure-renditions.ts), [stored-rendition reuse](scripts/measure-reuse.ts) and [materialization](scripts/measure-materialization.ts). Rerun them before changing limits, encoder settings or the native build, or before sizing a deployment. They do not qualify HDR.

Cleanup replaces deleted private objects with empty markers. Keep these markers for the installation's replay lifetime and exclude them from bucket lifecycle removal; deleting them would let a late write recreate the bytes. The [storage contracts](src/adapters/sources/storage.ts) qualify SeaweedFS. Another storage backend needs the same qualification.
