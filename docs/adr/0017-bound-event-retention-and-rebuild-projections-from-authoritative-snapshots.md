# Bound event retention and rebuild projections from authoritative snapshots

Status: proposed in [#162](https://github.com/rafaeltab/wallpaperdb/issues/162). Privacy and legal review is still open, so this decision is no claim of GDPR compliance.

Events and commands carry Profile IDs, and Profile events also carry names and Biographies. [ADR 0002](0002-project-profiles-into-the-graphql-read-model.md) first kept them forever, so that projections could be rebuilt from them. That conflicts with a User's right to erasure. NATS is therefore only a transport: messages expire within days. A new Catalogue index is filled from the services that own the data, as [ADR 0019](0019-backfill-projections-from-owner-snapshots.md) describes. A Profile ID is a [Clerk user ID](0001-use-clerk-user-ids-as-profile-ids.md), so it counts as personal data everywhere.

## Retention

| Data | Kept for |
| --- | --- |
| Event, command and result streams | 7 days |
| Quarantine streams, logs, metrics and traces | 14 days |
| Published outbox rows | 7 days |
| Profile events in User | 30 days |
| Completed Asset commands | 30 days |
| Erasure fences and Catalogue tombstones | 14 days |
| [Erasure ledger](0020-keep-erased-profile-ids-in-a-ledger-outside-the-databases.md) | 21 days |
| Backups, which don't exist yet ([#1496](https://github.com/rafaeltab/wallpaperdb/issues/1496)) | 14 days |

- **Profile events stay longer than other outbox rows.** They are the history that lets a User take back an earlier Handle, and an Access export includes them. An erasure deletes them at once. Only the event that announces the erasure stays for the 30 days.
- **The limits also drop unprocessed messages.** An outage that long is unlikely, and an operator can raise a limit while it lasts. Wallpaper ownership in User and measurements in Color Extractor have no backfill, so they can miss events.
- **Logs and traces never contain** Handles, Display names, Biographies or event payloads. Traces may contain Profile IDs.
- **Records without personal data may stay forever**, such as the ID of a deleted Asset.

## User erasure

- **Everything goes.** An erasure deletes the Profile and every Wallpaper and Asset the User contributed. An anonymous Wallpaper would have nobody left who could remove it. Private evidence is deleted too, without waiting for its normal expiry.
- **Late creations are refused.** A session token outlives its deleted identity, and a creation can wait in a stream and in quarantine. Wallpaper and Asset refuse an erased User for 14 days. That is shorter than the longest wait, so Asset also refuses every creation older than 10 days.
- **Messages and backups are never edited.** Their copies expire. A restore [repeats the erasures](0020-keep-erased-profile-ids-in-a-ledger-outside-the-databases.md).

## Holds

A legal or abuse hold will be an explicit record for one Profile, Wallpaper or Asset, with a reason, an owner and a review date. It pauses the deletion of the held bytes only. Delivery and discovery still stop at once. Holds aren't built.

## Provisional choices

- **An Erasure receipt can be read until 14 days after the erasure completes.** An unfinished one stays.
- **The receipt gives no date for the last copies.** No date can be guaranteed until backups exist and expire ([#1538](https://github.com/rafaeltab/wallpaperdb/issues/1538)).

## Considered options

- **Compacted streams that keep the latest event per subject**: Events about several entities break compaction by key, and old events can't fill a field that was added later.
- **Encrypting each User's data and destroying the key**: Encrypted columns break indexes and constraints. Restoring a backup of the keys brings the data back, and OpenSearch would still hold plain text.
- **OpenSearch's own delete versions (`index.gc_deletes`) instead of stored tombstones**: On OpenSearch 2.11.0 they didn't survive a flush and restart, so an older write brought a deleted Profile back.
