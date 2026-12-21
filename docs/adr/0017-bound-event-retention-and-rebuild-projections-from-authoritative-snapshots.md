# Bound event retention and rebuild projections from authoritative snapshots

Status: accepted in [#162](https://github.com/rafaeltab/wallpaperdb/issues/162). Supersedes the temporary indefinite-retention clause in [ADR 0002](./0002-project-profiles-into-the-graphql-read-model.md). Implementation and privacy/legal review remain separate gates before claiming GDPR compliance.

WallpaperDB treats NATS JetStream as a bounded event transport rather than a permanent store, classifies `Profile ID` (the immutable Clerk user ID from [ADR 0001](./0001-use-clerk-user-ids-as-profile-ids.md)) as personal data everywhere, and rebuilds projections from authoritative service snapshots instead of indefinite event replay.

## Retention and minimization

- **Domain and command streams**: `PROFILE`, `WALLPAPER`, `ASSET_COMMANDS`, `ASSET_RESULTS`, and `ASSET_OPERATIONS` use `max_age = 7 days`. Already-published messages age out naturally on erasure; `profile.deleted` and `wallpaper.deleted` drive immediate projection deletion. `ProfileUpdatedEvent.change` diffs remain as-is unless privacy review requests further minimization.
- **Quarantine and telemetry**: All quarantine/DLQ streams (including `GATEWAY_QUARANTINE` and `ASSET_QUARANTINE`) and observability data (`lgtm-data`) use `max_age = 14 days`. Free-form Profile data (`Display name`, `Biography`, `Handle`, raw event payloads) is banned from logs and traces; `Profile ID` is permitted only in bounded operational traces.
- **Service outboxes**: Published outbox rows across services prune after 7 days (designed so date-partition drops can be adopted later). `User`'s local `Profile event` log keeps its 30-day rolling window for normal operation and is actively purged on erasure.

## User erasure, terminal fences, and holds

- **Scope and orchestration**: `User` owns the durable User erasure workflow, coordinating Clerk deletion, `profile.deleted`, `DeleteAsset` for the Profile picture, `EraseContributor` in `Wallpaper`, and `EraseOwner` directly in `Asset`. User erasure always deletes both the Profile and all contributed Wallpapers and Assets, sharing the Wallpaper deletion path used for takedowns.
- **Owner-level erasure fences**: `Wallpaper` records a bounded erased-contributor fence (`EraseContributor`, TTL ≥ max JWT + 7-day stream `max_age`, default 14 days) rejecting late creation requests from still-valid stateless Clerk JWTs, deletes all existing Wallpapers for that `Profile ID`, and confirms completion. `Asset` records a bounded erased-owner fence (`EraseOwner`, default 14 days) rejecting late or in-flight `CreateAsset` commands without creating a live Asset or storing `ownerSubject`, terminally deletes and scrubs all existing `owned_assets` and `asset_commands` for that `(ownerNamespace, ownerSubject)`, and confirms completion. `User` marks the `Erasure receipt` complete only after `Wallpaper`, `Asset`, and `Clerk` all confirm.
- **Rolling evidence**: Erasure actively purges non-held rolling evidence (`User` `Profile event` details and `Asset` retired `Private evidence retention` bytes).
- **Terminal fences**: On terminal Asset deletion, `Asset` scrubs `owned_assets.owner_subject` to `NULL` and scrubs `ownerSubject` from `asset_commands.canonical`. The PII-free `(asset_id, deleted_at)` row remains permanent per [ADR 0011](./0011-unlink-profile-pictures-before-asynchronous-media-deletion.md) and [ADR 0012](./0012-own-stable-assets-and-immutable-sources-in-media.md); completed `asset_commands` rows may expire after 30 days once stream and quarantine windows have passed.
- **Erasure progress**: `User` issues a high-entropy, PII-free Erasure receipt token storing only coarse stage statuses/counts and the 14-day backup/queue expiry date, auto-deleted after 14 days.
- **Legal and abuse holds**: Defined in policy as explicit, scoped records (`Profile ID`, `Wallpaper ID`, or `Asset ID`) with mandatory hold type, reason, owner, and review/expiry date. Holds pause physical purge of only the held records and their private evidence while still disabling public delivery and Catalogue discovery immediately. Hold features are not implemented yet.

## Authoritative snapshot rebuilds and canary Gateway migrations

- **Service-owned backfill**: `User`, `Wallpaper`, `Asset`, and `Color Extractor` each expose an internal chunked snapshot/backfill API with per-owner monotonic version fencing. Gateway never reads another service's PostgreSQL database directly.
- **Durable color measurements**: `Color Extractor` gains its own durable PostgreSQL store to preserve first-Default-Source `Color measurements` ([ADR 0012](./0012-own-stable-assets-and-immutable-sources-in-media.md)), serve Gateway backfill, and delete measurements when a Wallpaper or Asset is deleted.
- **Standardized Gateway OpenSearch migrations and rollbacks**:
  1. Deploy `Gateway v2` alongside `Gateway v1`, each owning its versioned physical indices (`*_v1`, `*_v2`) and its own separate version-scoped NATS durable consumers (including a single consolidated `profile.>` consumer per deployment) so both receive every live create, update, and `*.deleted` erasure.
  2. Apply single-owner `profiles` upserts and deletes using OpenSearch `version_type=external` (with `index.gc_deletes >= 14d`) so PII-free Lucene version tombstones reject any redelivered upsert or stale backfill chunk with `version <= v_del`. Apply multi-owner `wallpapers` updates (`Wallpaper`, `Asset`, `Color Extractor`) using OpenSearch atomic CAS (`if_seq_no` + `if_primary_term` / `_update` with `upsert`) storing per-owner version fields (`wpVer`, `assetVer`, `colorVer`) plus a PII-free `deleted: true` tombstone (scrubbing payload/contributor fields immediately, filtered out of Catalogue queries, swept after 14 days) so no stale slice from any owner can overwrite a newer revision or resurrect a deleted Wallpaper.
  3. Keep `Gateway v2` out of load-balancer traffic until chunked authoritative backfill completes and live NATS consumers catch up.
  4. Shift traffic gradually from `v1` to `v2` (canary cutover).
  5. Keep `Gateway v1` alive and consuming live events (including `*.deleted`) for roughly 24 hours after reaching 100% on `v2`, allowing instant GDPR-safe rollback without resurrecting erased data, then shut down `v1`, remove its NATS durable consumers, and drop `*_v1` indices.

## Backups, restore, and other GDPR rights

- **Authoritative backups**: PostgreSQL backups (PITR/dumps) and SeaweedFS object storage (lifecycle expiry + volume vacuum) use a fixed **14-day** retention TTL and strict DR-only isolation.
- **Restore-time erasure suppression**: `User` alone writes `Profile ID`-only entries to an isolated erasure-suppression ledger (stored outside backed-up application databases, auto-pruned at **21 days**). Before opening traffic on any restore, the restore runbook replays the ledger against `User`, `Wallpaper` (deleting Wallpapers and setting `EraseContributor` fences), and `Asset` (deleting/scrubbing Assets and setting `EraseOwner` fences), and then runs `Asset`'s tombstone-to-SeaweedFS reconciliation (`owned_assets WHERE deleted_at IS NOT NULL`) so pre-erasure object blobs from skewed backup timestamps are purged without cross-service ledger writes. `Color Extractor` stays PII-free; skewed orphan color rows are invisible without `Wallpaper` and are reconciled asynchronously.
- **Derived stores**: OpenSearch indices and NATS JetStream streams are not restored from GDPR-scoped backups; OpenSearch is rebuilt from post-suppression authoritative services.
- **Access and Rectification**: Access exports pull authoritative current state plus still-retained ≤30-day `Profile event` history from `User`. Rectification mutates authoritative state and propagates via events. JetStream messages and backups are never edited in place.

## Scope

Implementation applies to the target architecture (`User`, `Wallpaper`, `Asset`, `Color Extractor`, `Gateway`). Legacy `Ingestor`, `Variant Generator`, and legacy `Asset` catalog tables must be retired before production launch rather than receiving new erasure or backfill paths.

## Considered options

- **Compacted JetStream state streams (`max_msgs_per_subject: 1` + tombstones)**: Rejected because JetStream tracks per-subject state in RAM, multi-entity events break single-key compaction, and compacted streams cannot backfill newly needed fields. See [EDA GDPR retention and rebuilds](../research/eda-gdpr-retention-and-rebuilds.md).
- **Per-User backup and event crypto-shredding**: Rejected because PostgreSQL physical/logical backups do not natively support per-user encryption, application-level column encryption breaks indexes and constraints, consumer scale forces a DEK table whose backup restoration can resurrect shredded keys, and key destruction does not erase plaintext in OpenSearch. See [GDPR backup erasure strategies](../research/gdpr-backup-erasure-strategies.md).
