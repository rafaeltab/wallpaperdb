# Restore a backup

A backup still holds Users who were erased after it was made. After every restore, erase them again before visitors can see them.

A restore depends on one part of NATS: the `ERASURE_LEDGER` stream. It names the erased Users of the last 21 days. Production must keep it apart from the databases, so that one failure can't take both. See the [ledger decision](../docs/adr/0020-keep-erased-profile-ids-in-a-ledger-outside-the-databases.md).

These steps use the local stack. A deployment runs the same operator scripts in the same order.

## Before you start

- Use backups that are at most 14 days old. A replay must finish within 20 days of the backup. After that, the ledger may no longer cover it.
- Never restore NATS. An older ledger misses the latest erasures, and the replay can't detect that.
- Never restore OpenSearch. It would show erased Profiles and Wallpapers again.
- The retired `profile-pictures` bucket is no longer replayed. Don't restore a manual backup that contains it without removing erased Users' objects separately.
- Copy the Asset bucket first if you want to keep every upload. An upload that was still pending in the Asset backup is deleted when it expires, even if it was accepted after the backup. The report doesn't name it.

## Steps

1. Stop the ingress and all applications: `make apps-stop`.
2. Restore the databases and buckets. They may come from different moments.
3. Start only the owners, without the ingress: `make apps-start SERVICE='asset user wallpaper color-extractor'`.
4. Run the replay with the time of the oldest backup you restored:

   ```sh
   make restore-replay RESTORED_TO=2026-01-31T04:00:00Z
   ```

5. If it fails, fix the cause and run it again. Repeating it is safe. Keep the ingress closed until it exits with 0.
6. Raise Gateway's `PROJECTION_VERSION`, so that it fills a [new index](../apps/gateway/docs/projection-versions.md). Delete the old indices.
7. Start everything: `make apps-start`.
8. Handle the [reported files](#reported-files) within 14 days of the restore.

## When the replay fails

- `restored-too-far-back`: The backup is older than 20 days. Use a newer one.
- `ledger-too-new`: The ledger was created after the backup was made, so it can miss erasures. Use a newer backup. There is no override, also not when the ledger is lost.
- `Unfinished` with `openCommands`: Wallpaper or Asset hasn't confirmed every erasure. Check that both are running.
- `Unfinished` with `quarantined`: Some cleanup gave up. [Recover it](../apps/asset/README.md#authority-and-recovery) first.

- `operator action failed`: One of the owners' answers is missing or incomplete, or a database can't be reached. No measurement was removed. Check that Asset, Wallpaper and Color Extractor are running.

## Removed color measurements

The replay prints the number of Assets whose color measurements it removed, as `forgotten`. Color Extractor removes the measurements of every Asset that Asset or Wallpaper says is deleted, and of every Asset that the restored Asset database doesn't know.

This differs from files without an Asset, which wait for your decision. A file may be the only copy of an upload. Measurements can't be used without their Asset.

If Color Extractor's backup is older than the others, live Wallpapers measured after it have no measurements in its database. The replay doesn't measure them again.

## Reported files

The replay writes `.restore/unowned-files.json`. It deletes none of the files in it.

- `unowned` files have no Asset. Most were uploaded after the database backup was made, and some may belong to erased Users. Save what you want to keep, then delete the rest:

  ```sh
  make restore-purge-unowned
  ```

  This checks each file again and skips it if it has an Asset by now.
- `unrecorded` files belong to a live Asset that doesn't know them, or have an unknown name. Nothing deletes these. Investigate them.

## Disk space

Erased bytes can stay on disk for up to 7 more days, until the weekly vacuum. Both restore commands run a vacuum themselves.
