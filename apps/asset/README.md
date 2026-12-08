# Asset

Asset owns stable Assets and their immutable Sources. Applications create empty owned Assets through protected durable commands. Authenticated Owners discover admission policy, prepare private candidates, accept the first Source and read its exact original bytes. The existing wallpaper and Profile picture delivery catalog remains alongside this lifecycle while its integrations are rebuilt.

## Core capabilities

- Keep Source admission separate from accepted membership. First acceptance atomically records Default, Source-set and delivery revisions, stable initial analysis provenance and the Creating application's logical confirmation outbox.
- Preserve encoded originals and verified mandatory geometry/format facts. Initial wallpaper admission is still SDR JPEG/PNG/WebP; canonical SDR pictures are square WebP, including verified animation. HDR models remain disabled until their exact paths qualify.
- Inspect each accepted Source asynchronously for range, color primaries, coded depth and alpha coverage. Unknown facts stay explicit, and reinspection keeps usable facts until an operator explicitly invalidates them.
- Answer byte-free public reads of an Asset's complete capability snapshot and its Default Source's reference facts and readiness. A pending or failed Default does not hide other Sources from the capability snapshot; until rendition processing qualifies, every Source is offered original-only.
- Serve exact Source bytes publicly at the stable [Asset URL](src/http/renditions.ts) when recorded facts prove the complete [Rendition request](src/capabilities/sources/rendition-request.ts). Lifecycle and Source membership are checked before `If-None-Match`. Responses use `no-cache` and strong ETags built from the delivery revision, selected Source and byte digest, so a replacement revalidates at the same URL. Requests that need processing return `422` until generation is implemented.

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

Mandatory and supplementary inspection isolate native decoding in child processes and verify animated frames individually. One configurable deployment-wide limiter admits two native files at once, at most one of them background work, so Source intake keeps capacity. Cancellation, deadline expiry and shutdown reap the child before its slot is released.

The [inspection measurement](scripts/measure-inspection.ts) runs the implemented supplementary path on maximum admitted profiles. On the recorded development host the worst 100-megapixel wallpaper took under one second and about 340 MiB of child memory; animated pictures cost roughly 4 ms per 512-square frame. The default per-file deadline of 30 seconds follows from that measurement. Longer work fails technically, retries and then quarantines for operator attention. Repeat the measurement before changing limits or sizing a deployment; it does not qualify HDR processing or the [materialization work](https://github.com/rafaeltab/wallpaperdb/issues/457).

Cleanup replaces reclaimed private payloads with empty deletion markers. Retain these markers for the installation's replay lifetime and exclude them from bucket lifecycle removal: deleting an object outright would let a late conditional immutable write recreate its bytes. The [storage contracts](src/adapters/sources/storage.ts) qualify SeaweedFS behavior; another storage implementation needs equivalent qualification.
