# Asset

Asset owns stable Assets and their immutable Sources. Applications create empty owned Assets through protected durable commands. Authenticated Owners discover admission policy, prepare private candidates, accept the first Source and read its exact original bytes.

Read the [domain context](GLOSSARY.md) and [storage ownership decision](../../docs/adr/0012-own-stable-assets-and-immutable-sources-in-media.md) before changing delivery or replaying events.

## Core capabilities

- Keep Source admission separate from accepted membership. First acceptance atomically records the Default Source, revisions and the Creating application's confirmation.
- Preserve encoded originals and their verified geometry and format. Wallpapers admit SDR JPEG, PNG and WebP; Profile pictures are square SDR WebP or HDR AVIF, including animation, or HDR JPEG with a gain map.
- Inspect each accepted Source in the background for range, color primaries, depth and alpha. Unknown facts stay explicit.
- Answer byte-free reads of an Asset's capability snapshot and its Default Source's facts and readiness.
- Serve exact Source bytes and qualified SDR resizes and conversions to JPEG, PNG, WebP, AVIF and GIF at the stable [Asset URL](src/http/renditions.ts), using the shared [Rendition request](src/capabilities/sources/rendition-request.ts). Pending or incomplete Sources serve only their original. Animations stay animated in WebP and GIF. Delivery never stores on-request output.

## Authority and recovery

The [author routes](src/http/sources.ts) define the Owner interface; the [authority parser](src/authority.ts) defines trusted configuration.

The [development authority setup](scripts/development-authority.ts) keeps existing credentials, permissions and origins. Pass `--authorized-origin` to add a browser origin. After changing a trusted policy file, activate it with the [operator script](scripts/operator.ts) before restarting. Admission changes apply only to future acceptance.

Only the Creating application can delete a whole Asset. Owner erasure is the exception: an application with the `erase-owner` operation deletes an Owner's Assets from every application. Grant it only to User. Credential rotation must keep an application's identity.

Asset refuses to start on an authority file without `erasureLedger`. To upgrade a file and let User erase Owners:

1. Add the `erasureLedger` logins, and add `erase-owner` to `applications.user.allowedOperations`. Give User its ledger login. In development, `make install` does all of this.
2. Reload NATS with the broker configuration generated from the file.
3. Run the operator script with `provision`, then with `activate`.
4. Restart Asset, then User.

Exhausted Source confirmations, cleanup and inspection wait for an operator to recover them with the [operator script](scripts/operator.ts). No Owner route can recover them. Until `recover-cleanup` succeeds, quarantined cleanup keeps its bytes and the Owner's identity, even after that Owner's erasure was confirmed.

`ASSET_COMMANDS`, `ASSET_RESULTS` and `ASSET_OPERATIONS` drop messages after 7 days, even unprocessed ones. If an outage or a blocked quarantine may last longer:

1. Raise `max_age` on the affected streams with the application's operator credentials. Use a longer limit, not 0: provisioning keeps a longer limit but resets 0 to the default.
2. Set it back to 7 days once the backlog is processed.

A longer limit doesn't save old creations: Asset rejects a creation issued more than 10 days ago, also after recovery from `ASSET_QUARANTINE`.

You can also raise the 14-day limit of `USER_QUARANTINE` and `COLOR_EXTRACTOR_QUARANTINE`, but not to exactly 30 days. That was the former limit, so their services lower it to 14 at the next start. They warn about any other longer limit and refuse to start with a shorter one.

Never recover a message that is more than 28 days old into the `WALLPAPER` or `ASSET` stream. By then, Gateway and User have forgotten which Wallpapers and Assets were deleted, so a deleted Wallpaper could come back.

## Processing and storage limits

Sharp runs inspection, rendition and materialization work in child processes, so cancellation and deadlines can stop native work. Each Asset service process has one limiter that keeps capacity for foreground intake and delivery. Its limits apply per process, so every replica adds its own. The Color Extractor runs outside this limiter.

Default limits come from measurements on maximum admitted inputs: [inspection](scripts/measure-inspection.ts), [renditions](scripts/measure-renditions.ts), [stored-rendition reuse](scripts/measure-reuse.ts) and [materialization](scripts/measure-materialization.ts). Rerun them before changing limits, encoder settings or the native build, or before sizing a deployment. They do not qualify HDR.

`sourceOperations.maxStagedBytes` also sets how long an animated HDR Profile picture may be. When you raise it:

1. Raise `renditionProcessing.maxAnimationPixels` too for more than 50 megapixels over all frames. It also applies to SDR animations.
2. Raise `renditionProcessing.timeoutMs`. At 512 MiB, 190 frames took up to 83 seconds, more than the default 60. A crop that runs out of time asks the user for a shorter animation and keeps their edit.

Cleanup replaces deleted private objects with empty markers. Keep these markers for the installation's replay lifetime and exclude them from bucket lifecycle removal; deleting them would let a late write recreate the bytes. The [storage contracts](src/adapters/sources/storage.ts) qualify SeaweedFS. Another storage backend needs the same qualification.
