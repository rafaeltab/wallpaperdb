# Asset

Asset owns stable Assets and their immutable Sources. Applications create empty owned Assets through protected durable commands. Authenticated Owners discover admission policy, prepare private candidates, accept the first Source and read its exact original bytes. The existing wallpaper and Profile picture delivery catalog remains alongside this lifecycle while its integrations are rebuilt.

## Core capabilities

- Keep Source admission separate from accepted membership. First acceptance atomically records Default, Source-set and delivery revisions, stable initial analysis provenance and the Creating application's logical confirmation outbox.
- Preserve encoded originals and verified mandatory geometry/format facts. Initial wallpaper admission is still SDR JPEG/PNG/WebP; canonical SDR pictures are square WebP, including verified animation. HDR models remain disabled until their exact paths qualify.
- Inspect each accepted Source asynchronously for range, color primaries, coded depth and alpha coverage. Unknown facts stay explicit, and reinspection keeps usable facts until an operator explicitly invalidates them.
- Answer byte-free public reads of an Asset's complete capability snapshot and its Default Source's reference facts and readiness. A pending or failed Default does not hide other Sources from the capability snapshot. Static SDR JPEG, PNG and WebP Sources with complete supplementary facts publish every jointly qualified resize and format, gamut, depth and transparency conversion (JPEG, PNG, WebP, AVIF and GIF outputs) under declared operational limits; pending, incomplete or animated Sources remain original-only.
- Serve exact Source bytes (including their metadata) and qualified static SDR resizes and format, gamut, depth and transparency conversions publicly at the stable [Asset URL](src/http/renditions.ts) using the shared [Rendition request](src/capabilities/sources/rendition-request.ts). Lifecycle and Source membership are checked before `If-None-Match`. Resizes follow the numeric/`preserve`/`inherit` dimension matrix with half-up rational rounding, at-most-one-pixel explicit pair correction without enlargement, orientation normalization, color-profile preservation or 8-bit sRGB/Display-P3 conversion, and private metadata removal. Responses use `no-cache` and strong representation-specific ETags built from the delivery revision, selected Source and actual bytes (`HEAD` omits values requiring generation). Generated output enforces the configurable 64 MiB encoded cap in bounded transient staging before sending success headers.

- Deliver original wallpapers and resize them to requested dimensions with contain, cover, or fill behavior.
- Choose a suitable pre-generated variant for a resize and fall back to the original when the variant object is missing.
- Serve current Profile pictures only after checking with User that the picture remains publicly available.
- Keep the delivery catalog consistent when events are repeated or arrive out of order, and announce available wallpaper renditions for discovery.
- Make successful asset responses cacheable as immutable content. Origin checks cannot recall Profile pictures already cached by clients.

## Technology choices

PostgreSQL commits delivery catalog changes together with their pending availability announcements so they can recover after interrupted publication. Sharp performs resizing in isolated worker processes so cancelled requests can stop native image work.

Read the [domain context](GLOSSARY.md), [delivery decision](docs/adr/0001-replay-safe-delivery-catalog.md) and [storage ownership decision](../../docs/adr/0012-own-stable-assets-and-immutable-sources-in-media.md) before changing delivery or replaying events.

## Authority changes and recovery

The [author routes](src/http/sources.ts) define the Owner interface; the [authority parser](src/authority.ts) defines trusted configuration. Candidate expiry, evidence retention, and original-read lifetimes are separate policies.

The [development authority setup](scripts/development-authority.ts) preserves existing credentials, permissions, and authorized origins. It includes `zerotwo` on the worktree's ingress port by default. Its repeatable `--authorized-origin` option adds explicit HTTP(S) browser origins to Asset and the generated Wallpaper configuration. Origins include scheme, hostname, and port; rerunning setup retains additions. After changing a trusted policy file, use the [operator's controlled activation](scripts/operator.ts) before restarting. Bootstrap never replaces an active revision. Admission changes affect future acceptance without withdrawing accepted Sources. Enable deletion explicitly in existing development authority files when required.

Only the protected Creating-application channel authorizes full Asset deletion. Deletion disables new Source operations and original reads before physical cleanup finishes. Accepted reads retain their finite protection. Replayed commands preserve recorded outcomes; credential rotation must preserve the Creating application's identity.

Exhausted Source confirmations, cleanup and supplementary inspection require deliberate operator recovery. Candidate status reads do not reset retry budgets. Cleanup notices carry the exact responsibility ID for the operator's recovery command; no Owner route grants recovery authority. Consult the [operator entry point](scripts/operator.ts) for commands.

## Storage and processing limits

Mandatory inspection, proportional SDR rendition processing and supplementary inspection isolate native work in child processes and verify animated frames individually. One configurable deployment-wide limiter admits two native files at once, at most one of them background work, so foreground intake and on-request delivery keep capacity. Cancellation, deadline expiry and shutdown reap the child and remove bounded transient staging before the slot is released.

The [inspection measurement](scripts/measure-inspection.ts) runs the implemented supplementary path on maximum admitted profiles. On the recorded development host the worst 100-megapixel wallpaper took under one second and about 340 MiB of child memory; animated pictures cost roughly 4 ms per 512-square frame. The default per-file inspection deadline of 30 seconds follows from that measurement. Longer work fails technically, retries and then quarantines for operator attention.

The [rendition measurement](scripts/measure-renditions.ts) runs the implemented proportional SDR resize path on maximum admitted 100-megapixel JPEG, 8-bit/16-bit PNG and WebP profiles. Resizing to near-100 MP progressive JPEG spiked child memory to ~843 MiB, whereas bounding generated output to 8K (`7680` per axis, `33.18 MP` total) kept worst-case 100 MP 16-bit RGBA PNG and WebP resizes under 3.8 s and ~450 MiB child RSS, and noisy PNG outputs bounded under the confirmed configurable 64 MiB encoded output cap with a 30-second default deadline. It also converts 8K noisy and smooth 8-bit Sources to AVIF, WebP, PNG and GIF, drops or composites the alpha of a 100 MP 16-bit PNG, and narrows a 100 MP Display-P3 JPEG to sRGB, all under the same limits: the slowest took about 13 s (the gamut conversion) and the largest child peaked at about 1.6 GiB RSS (narrowing the 100 MP 16-bit PNG to 8 bits, which happens in memory without color management), while noisy 8K PNG output exceeded the encoded output cap. AVIF encodes at effort 1 because the default effort took over 20 s and 3.1 GiB for smooth 8K JPEG content. Repeat both measurements before changing limits or sizing a deployment; they do not qualify HDR processing or the [materialization work](https://github.com/rafaeltab/wallpaperdb/issues/457).

Cleanup replaces reclaimed private payloads with empty deletion markers. Retain these markers for the installation's replay lifetime and exclude them from bucket lifecycle removal: deleting an object outright would let a late conditional immutable write recreate its bytes. The [storage contracts](src/adapters/sources/storage.ts) qualify SeaweedFS behavior; another storage implementation needs equivalent qualification.
