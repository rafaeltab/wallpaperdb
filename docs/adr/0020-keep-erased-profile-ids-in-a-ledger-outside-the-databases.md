# Keep erased Profile IDs in a ledger outside the databases

Status: accepted in [#1377](https://github.com/rafaeltab/wallpaperdb/issues/1377), under [#162](https://github.com/rafaeltab/wallpaperdb/issues/162). Two choices below are provisional.

A database backup brings back Users who were erased after it was made. The restored database can't know that. User therefore writes each erased Profile ID to a NATS stream that no database backup contains, and an operator replays it after a [restore](../../infra/restore.md).

- **Contents**: An entry holds a Profile ID and a time, nothing else. The stream has its own NATS account. User can only add and read entries.
- **Retention**: Entries expire after 21 days. Backups live for 14, which leaves a week to restore the oldest one. NATS removes expired entries itself.
- **Order**: User sends no erasure command and deletes no Clerk identity before the ledger has the entry. It writes another entry before it reports the erasure as complete. While the ledger is unavailable, erasures wait and User raises a dependency alert.
- **Failure domain**: The databases and the ledger must not fail together. Locally they share a host. Production must separate them.

## Provisional choices

- **No override for a lost ledger**: The replay refuses a restore that the ledger doesn't cover. Opening the site anyway could show erased people again.
- **Files without an Asset are reported, not deleted**: A bucket is often newer than the restored database, so these files can be recent uploads of people who weren't erased. An operator decides within 14 days.

## Considered options

- **A table in the User database**: It would be restored together with the data it must correct.
- **A separate database**: It needs its own backups, migrations and pruning for one small list.
- **Files in object storage**: Buckets are restored too, and expiry rules on unversioned SeaweedFS buckets are easy to get wrong.
