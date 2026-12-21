# GDPR right to erasure in backups: production strategies

Research completed 2026-12-21. Compares how large-scale teams handle [GDPR Article 17][gdpr-art17] erasure in backups across PostgreSQL, S3/SeaweedFS, OpenSearch, and NATS JetStream: **per-user crypto-shredding** vs. **short-TTL immutable backups with a restore-time erasure-suppression ledger**.

See also [Event retention, GDPR erasure, and read-model rebuilds](eda-gdpr-retention-and-rebuilds.md).

## 1. How big tech companies handle GDPR erasure in backups

Large operators rarely encrypt individual PostgreSQL rows with per-user keys for backup crypto-shredding. They combine **immediate live deletion**, **short fixed backup TTLs**, and **post-restore erasure replay**, reserving crypto-shredding for long-retention WORM archives or per-tenant B2B silos ([AWS KMS][aws-kms-envelope], [Google Cloud][gcp-deletion]).

| Organization | Strategy | Primary-source details |
| --- | --- | --- |
| **Slack** | Short rolling TTL + isolation | Hard-deletes live data immediately; DR backups permanently destroyed within **14 days** ([Slack Privacy][slack-deletion]). |
| **Google Cloud** | Multi-stage expiry + crypto erase | Soft-delete (≤30d), active purge (~2 months), permanent removal from aggregate DR backups within **180 days** ([Google Cloud Deletion][gcp-deletion]). |
| **Meta (DELF / SCARF)** | Hot graph deletion + rolling backups | DELF cascades deletes across live stores; immutable backups expire on finite rolling rotation ([Meta DELF][meta-delf], [SCARF][meta-scarf]). |
| **Dropbox** | Bounded purge + short recovery | Live objects purged on strict deadlines; bounded recovery windows (e.g., 7 days) ([Dropbox Magic Pocket][dropbox-objectstore], [Lifecycle][dropbox-lifecycle]). |
| **Airbnb & Uber** | Centralized orchestrator + bounded backups | Obliviate and DLM fan out erasure across live/offline stores with bounded backup retention and post-restore reconciliation ([Airbnb][airbnb-obliviate], [Uber][uber-dlm]). |
| **Stripe** | Legal-hold redaction + bounded backups | Legally required AML/KYC records (Art. 17(3)(b)) isolated/redacted separately from erasable profile data ([Stripe Privacy][stripe-privacy], [Redaction][stripe-redaction]). |

## 2. Crypto-shredding for backups: mechanics and traps

- **PostgreSQL friction:** `pg_basebackup` + WAL archiving and `pg_dump` do not natively support per-user encryption ([PostgreSQL PITR][pg-pitr], [pg_basebackup][pg-basebackup], [Backup][pg-backup]), forcing application-level or `pgcrypto` column encryption ([pgcrypto][pg-pgcrypto]). Non-deterministic AEAD breaks B-tree range queries, `ORDER BY`, `LIKE`, full-text search, and `UNIQUE`/`FOREIGN KEY` constraints ([PostgreSQL Encryption][pg-encryption]). Multi-subject rows create key-ownership conflicts.
- **Object storage:** Client-side envelope encryption works more cleanly on opaque blobs, though object keys and metadata must remain PII-free.
- **Key-store backup resurrection trap:** AWS KMS defaults to **100,000 customer-managed keys per Region** ([AWS KMS Quotas][aws-kms-quotas]) with a **7–30 day** `PendingDeletion` wait ([AWS KMS Delete][aws-kms-delete]); Google Cloud KMS requires **24h min / 30d default** `DESTROY_SCHEDULED` ([GCP KMS Destroy][gcp-kms-destroy]). Consumer scale (>100k users) forces an application DEK table—and restoring a pre-erasure backup of that table resurrects shredded keys unless guarded by a key-deletion suppression ledger or external HSM.
- **Downstream gap & overhead:** Shredding a DEK does not erase plaintext in OpenSearch or caches, and cached DEKs in app memory/Redis must be evicted on erasure.

### Regulatory stance

| Authority | Short-TTL backups + "put beyond use" | Crypto-shredding |
| --- | --- | --- |
| **UK ICO** | Accepts putting backups **"beyond use"** (isolated, unused operationally, fixed short overwrite schedule, disclosed to users) ([ICO][ico-erasure]). | Accepts when encryption is strong and keys are irreversibly destroyed ([ICO][ico-erasure]). |
| **CNIL** | Accepts finite rolling retention with technical safeguards preventing **resurrection** on restore ([CNIL Backups][cnil-backups]). | Accepts only with isolated keys, strong ciphers, and deletion of all off-chain/backup key copies ([CNIL Blockchain][cnil-blockchain]). |
| **EDPB** | 2025 CEF report (32 DPAs, 764 controllers; published Feb 2026) expects finite retention, strict isolation, and automated erasure replay on restore ([EDPB CEF 2025][edpb-cef-2025]). | Evaluates whether any party can still reconstruct the data; recoverable key backups fail. |
| **NIST SP 800-88** | N/A. | Defines Cryptographic Erase as *Purge* only with ≥128-bit AES, no prior plaintext, and zeroization of all key copies ([NIST SP 800-88][nist-800-88]). |

## 3. Short-TTL backups + restore-time erasure-suppression ledger

1. **Short fixed rolling TTL (7–30 days)** for PostgreSQL basebackups/WAL and object-storage noncurrent versions.
2. **Strict DR-only isolation ("beyond use"):** Never mount or query production backups for analytics, staging, or support.
3. **Isolated erasure-suppression ledger:** Stored outside backed-up app DBs so restores never roll it back; stores only PII-free opaque IDs (or keyed hashes), erasure timestamp, and scope; auto-prunes after `max_backup_ttl + margin`.
4. **Mandatory pre-traffic restore gate:** Restore isolated, run idempotent ledger replay across restored DBs and object storage, verify zero matches, then open traffic. Test in routine DR drills.

### Store-specific edge cases

- **S3 / SeaweedFS:** Versioned buckets turn `DELETE` into delete markers + noncurrent versions ([AWS S3 Versioning][aws-s3-versioning]). Set Lifecycle `NoncurrentVersionExpiration` (7–30 days) and `ExpiredObjectDeleteMarker` ([AWS S3 Lifecycle][aws-s3-lifecycle]); avoid long Object Lock on PII buckets ([AWS S3 Object Lock][aws-s3-object-lock]). In SeaweedFS, ensure volume **vacuum** reclaims deleted blobs ([SeaweedFS][seaweedfs-repo]) and keep any `-master.deletionRetention` within backup TTL ([SeaweedFS Docs][seaweedfs-recovery]).
- **OpenSearch:** Do **not** restore GDPR-scoped search indices from snapshots ([OpenSearch Snapshots][opensearch-snapshot]); rebuild from post-suppression PostgreSQL via chunked backfill + alias swap.
- **NATS JetStream:** Keep `max_age` short and avoid long-lived backups of PII streams.

## 4. Recommendation matrix for WallpaperDB

| Component | Strategy | Why not crypto-shredding? |
| --- | --- | --- |
| **PostgreSQL** | 7–30 day rolling PITR/basebackups + isolated suppression ledger replayed before traffic cutover | Breaks SQL indexes/constraints; introduces DEK-table resurrection trap |
| **S3 / SeaweedFS** | Hard-delete + bounded noncurrent-version lifecycle expiry + SeaweedFS vacuum + restore ledger replay | Only needed if >30-day immutable WORM archives are later required |
| **OpenSearch** | No DR snapshot restore; rebuild from post-suppression authoritative services | Inverted indexes require plaintext; rebuild removes backup scope |
| **NATS JetStream** | Short `max_age`, no long-lived PII stream backups | Short TTL bounds residual exposure without key management |
| **Suppression ledger** | Isolated store, opaque IDs + timestamp + scope, auto-pruned after `max_backup_ttl + margin` | Lightweight control plane keeping restores compliant |

## Sources

- [GDPR Article 17][gdpr-art17], [UK ICO][ico-erasure], [CNIL Backups][cnil-backups], [CNIL Blockchain][cnil-blockchain], [EDPB CEF 2025][edpb-cef-2025], [NIST SP 800-88][nist-800-88]
- [Slack Privacy][slack-deletion], [Google Cloud Deletion][gcp-deletion], [GCP KMS Destroy][gcp-kms-destroy], [AWS KMS Envelope][aws-kms-envelope], [AWS KMS Delete][aws-kms-delete], [AWS KMS Quotas][aws-kms-quotas]
- [AWS S3 Versioning][aws-s3-versioning], [S3 Lifecycle][aws-s3-lifecycle], [S3 Object Lock][aws-s3-object-lock]
- [PostgreSQL Backup][pg-backup], [PITR][pg-pitr], [`pg_basebackup`][pg-basebackup], [Encryption][pg-encryption], [`pgcrypto`][pg-pgcrypto]
- [SeaweedFS GitHub][seaweedfs-repo], [SeaweedFS Docs][seaweedfs-recovery], [OpenSearch Snapshots][opensearch-snapshot]
- [Meta DELF][meta-delf], [Meta SCARF][meta-scarf], [Dropbox Magic Pocket][dropbox-objectstore], [Dropbox Lifecycle][dropbox-lifecycle], [Airbnb Obliviate][airbnb-obliviate], [Uber DLM][uber-dlm], [Stripe Privacy][stripe-privacy], [Stripe Redaction][stripe-redaction]

[gdpr-art17]: https://gdpr-info.eu/art-17-gdpr/
[ico-erasure]: https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/individual-rights/right-to-erasure/
[cnil-backups]: https://www.cnil.fr/fr/le-droit-leffacement-supprimer-vos-donnees-en-ligne
[cnil-blockchain]: https://www.cnil.fr/en/blockchain-and-gdpr-solutions-responsible-use-blockchain-context-personal-data
[edpb-cef-2025]: https://www.edpb.europa.eu/news/news/2025/cef-2025-launch-coordinated-enforcement-right-erasure_en
[nist-800-88]: https://csrc.nist.gov/pubs/sp/800/88/r1/final
[slack-deletion]: https://slack.com/trust/data-management/privacy-principles
[gcp-deletion]: https://cloud.google.com/docs/security/deletion
[gcp-kms-destroy]: https://cloud.google.com/kms/docs/destroy-restore
[aws-kms-envelope]: https://docs.aws.amazon.com/kms/latest/developerguide/concepts.html#enveloping
[aws-kms-delete]: https://docs.aws.amazon.com/kms/latest/developerguide/deleting-keys.html
[aws-kms-quotas]: https://docs.aws.amazon.com/kms/latest/developerguide/resource-limits.html
[aws-s3-versioning]: https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html
[aws-s3-lifecycle]: https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-expire-general-considerations.html
[aws-s3-object-lock]: https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html
[pg-backup]: https://www.postgresql.org/docs/current/backup.html
[pg-pitr]: https://www.postgresql.org/docs/current/continuous-archiving.html
[pg-basebackup]: https://www.postgresql.org/docs/current/app-pgbasebackup.html
[pg-encryption]: https://www.postgresql.org/docs/current/encryption-options.html
[pg-pgcrypto]: https://www.postgresql.org/docs/current/pgcrypto.html
[seaweedfs-repo]: https://github.com/seaweedfs/seaweedfs
[seaweedfs-recovery]: https://docs.seaweedfs.com/
[opensearch-snapshot]: https://opensearch.org/docs/latest/tuning-your-cluster/availability-and-recovery/snapshots/snapshot-restore/
[meta-delf]: https://engineering.fb.com/2020/03/23/security/delf/
[meta-scarf]: https://engineering.fb.com/2023/10/24/data-infrastructure/automating-dead-code-cleanup/
[dropbox-objectstore]: https://dropbox.tech/infrastructure/inside-the-magic-pocket
[dropbox-lifecycle]: https://dropbox.tech/developers/automating-user-lifecycle-management
[airbnb-obliviate]: https://medium.com/airbnb-engineering/automating-data-protection-at-scale-part-3-3d648f8241d2
[uber-dlm]: https://www.uber.com/blog/evolution-of-data-lifecycle-management-at-uber/
[stripe-privacy]: https://stripe.com/privacy-center/legal
[stripe-redaction]: https://docs.stripe.com/privacy-center/redaction
