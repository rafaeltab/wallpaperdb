# Research

- [HDR conversion](hdr-conversion.md): strongest native processing candidates,
  measured capabilities and limitations, and evidence for the Media and Profile
  picture implementation plans. The complete proof suite stays on its separate
  research branch.
- [Color querying](color-querying/README.md): numerical reference and evidence for changes to extraction and ranking.
- [Event retention, GDPR erasure, and read-model rebuilds](eda-gdpr-retention-and-rebuilds.md): primary-source patterns for bounded retention, GDPR Article 17 erasure, backup restores, projection rebuilds, and NATS JetStream capabilities.
- [GDPR right to erasure in backups](gdpr-backup-erasure-strategies.md): primary-source comparison of per-user crypto-shredding versus short-TTL backups with a restore-time erasure-suppression ledger across PostgreSQL, S3/SeaweedFS, OpenSearch, and NATS JetStream.
