# Event retention, GDPR erasure, and read-model rebuilds in EDA

Research completed 2026-12-21. Primary-source evidence on how large-scale event-driven systems handle event retention, [GDPR Article 17][gdpr-art17] erasure, backup restores, and projection rebuilds, plus verified NATS JetStream capabilities.

## 1. Event retention and GDPR erasure patterns at scale

Append-only logs do not support cheap in-place updates or surgical deletes across historical segments ([Apache Kafka docs][kafka-docs], [Confluent][confluent-gdpr]). Large operators combine four patterns by data tier.

### Bounded event retention (transport, not system of record)

Treat the broker as a short-TTL transport buffer (`retention.ms` in Kafka; `max_age` in JetStream) rather than a permanent store ([Apache Kafka docs][kafka-docs], [NATS JetStream streams][nats-streams]).

- **Erasure:** Authoritative state lives in mutable service DBs where hard delete or redaction runs immediately. In-flight events expire within hours to days, well inside GDPR's one-month window.
- **Trade-off:** Read models cannot rebuild from offset zero by replaying the stream alone; rebuilds need an authoritative snapshot/backfill path (Section 2).

### Log compaction and tombstones

- **Apache Kafka:** `cleanup.policy=compact` retains the latest value per key ([Kafka compaction][kafka-compaction]). A `null`-payload tombstone signals deletion and is retained for `delete.retention.ms` (default 24h) so lagging consumers observe deletes before compaction removes them ([Kafka topic configs][kafka-delete-retention]). Compaction runs asynchronously on closed segments.
- **NATS JetStream:** Supports `max_msgs_per_subject` (e.g., `1` for latest state), atomic subject replacement via `allow_rollup` (`Nats-Rollup: sub`), subject purge (`$JS.API.STREAM.PURGE.{stream}`), and secure single-message erase (`$JS.API.STREAM.MSG.DELETE.{stream}`) ([NATS streams][nats-streams], [NATS API][nats-api]).
- **Trade-off:** Works only when every record carrying personal data is keyed by the erasure subject; cross-entity events break single-key compaction.

### Crypto-shredding

Encrypt PII fields with a per-subject DEK wrapped by a KMS KEK (envelope encryption); destroying the DEK makes historical ciphertext unreadable ([Confluent][confluent-gdpr]). Used mainly for immutable audit/analytical logs where deletion is infeasible.

- **Operational pitfalls:** Millions of users create DEK sprawl (forcing a separate DEK store); destroying a DEK **does not erase plaintext already decrypted into Postgres, OpenSearch, or caches**; encrypted fields break full-text search; multi-subject events risk over-erasure; every replay consumer must treat missing DEKs as redactions; and restoring a pre-erasure DEK-store backup resurrects shredded data.

### Claim-check and thin notification events

Emit opaque IDs and change markers only; consumers fetch authoritative state on demand ([Fowler][fowler-eda], [EIP Claim Check][eip-claim-check]). Deleting at the owner stops future fetches immediately, at the cost of callback load and temporal coupling (late consumers see current, not historical, state).

### Centralized deletion orchestration and redaction

- **Airbnb (Obliviate):** Centralized Data Subject Rights orchestrator using Kafka queues and Thrift schemas to fan out erasure across microservices and offline stores ([Airbnb Engineering][airbnb-obliviate]).
- **Uber (DLM):** Unified lifecycle platform enforcing age-based retention, closed-account PII deletion, and on-demand GDPR erasure ([Uber Engineering][uber-dlm]).
- **Stripe:** Separates immediate profile deletion from redaction/restricted retention for legally mandated financial/tax records under [GDPR Art. 17(3)(b)][gdpr-art17] ([Stripe Redaction][stripe-redaction]).

### Pattern comparison

| Pattern | Broker role | Erasure mechanism | Stream rebuild? | Main cost |
| --- | --- | --- | --- | --- |
| Bounded TTL (`max_age`) | Short-lived transport | Delete in source DB + TTL expiry | No; snapshot/backfill | Backfill path required |
| Compaction + tombstones | Latest-state log per key | Tombstone / rollup / subject purge | Latest state only | Subject-key coupling; RAM overhead |
| Crypto-shredding | Immutable long-lived log | Destroy per-subject DEK | With missing-key handling | DEK ops, backup sync, still needs downstream delete |
| Claim-check / thin events | Change notification bus | Delete at owner | Owner backfill | Owner read load; no historical payload |

## 2. Projection and read-model rebuilds at scale

### Authoritative snapshot/backfill

- **Netflix DBLog:** Syncs relational sources to targets like Elasticsearch without table locks ([Netflix Tech Blog][netflix-dblog], [arXiv:2010.12597][dblog-paper]). Reads primary-key chunks bracketed by **Low/High Watermarks (LWM/HWM)** in the transaction log; any key touched by live log events between LWM and HWM is discarded from the chunk buffer so the live event wins.
- **Debezium Incremental Snapshots:** Adopts DBLog's watermark algorithm via a source **signaling table** (`execute-snapshot`) for lock-free pause/resume backfills alongside live WAL streaming ([Debezium Incremental Snapshots][debezium-incremental], [Debezium Signaling][debezium-signaling]).
- **DoorDash & Netflix AMP:** Decouple Elasticsearch backfills from primary DBs via Kafka/Flink pipelines (DoorDash cut catalog backfills from 1–2 weeks to 6.5 hours) ([DoorDash Engineering][doordash-indexing], [Netflix AMP][netflix-amp]).

### Compacted state stream vs. explicit snapshot backfill

| Dimension | Compacted state stream | Explicit owner backfill |
| --- | --- | --- |
| Source DB load | None | Bounded chunked reads |
| Broker memory/storage | Full live corpus forever; JetStream RAM per subject | Small short-TTL window |
| Schema evolution | Cannot backfill unpublished fields | Reads current authoritative schema |
| GDPR erasure | Needs per-key tombstones/purges | Source delete excludes from future snapshots |

### Ordering, idempotency, and race-condition handling

1. **Watermark deduplication (DBLog / Debezium):** Drop chunk rows touched by live log events between LWM and HWM ([arXiv:2010.12597][dblog-paper]).
2. **Monotonic version fencing:** Attach an authoritative monotonic version per entity. Use conditional Postgres upserts (`WHERE excluded.version > target.version`) plus delete tombstones, and OpenSearch `version_type=external` / `external_gte` ([OpenSearch Index API][opensearch-index]) so delayed backfill rows never overwrite newer live events.
3. **Catch-up `_reindex`:** Use `"op_type": "create"` and `"conflicts": "proceed"` to fill missing docs without overwriting newer dual-written docs ([OpenSearch Reindex API][opensearch-reindex]).
4. **Blue/green cutover via aliases:** Read through OpenSearch aliases ([OpenSearch Index Aliases][opensearch-aliases]), backfill + live-tail `index_v2` with version fencing, then atomically swap `POST /_aliases` from `index_v1` to `index_v2`.

## 3. Backups and restore under GDPR

Regulators recognize surgical deletion inside immutable backups is often infeasible ([ICO][ico-erasure], [CNIL][cnil-backups]):

- **UK ICO:** Put backup data **"beyond use"**—isolate under strict access controls, do not process operationally, rotate on a short fixed schedule, and disclose that schedule to data subjects ([ICO][ico-erasure]).
- **CNIL / EU DPAs:** Keep backup retention short and guarantee erased data is **never resurrected** on restore ([CNIL][cnil-backups]).

**Bounded backup TTL + erasure-suppression ledger ("do-not-resurrect" log)**—storing only PII-free erased IDs for the max backup TTL and replaying deletes on restore before opening traffic—is the standard, reliable alternative to end-to-end backup crypto-shredding (which breaks if a DEK-store backup predating erasure is restored).

## 4. NATS JetStream capabilities and limits

- **Retention & discard:** `max_age` (0 = unlimited), `max_msgs_per_subject` (e.g., `1` for latest per subject), `discard: old | new` ([NATS streams][nats-streams]).
- **Deletion, purge, & rollups:** `$JS.API.STREAM.MSG.DELETE.{stream}` securely overwrites payload bytes (`no_erase: false`) and leaves a sequence gap; `$JS.API.STREAM.PURGE.{stream}` supports `filter` (subject/wildcard), `seq`, and `keep`; `allow_rollup_hdrs` (`Nats-Rollup: sub` or `all`) atomically replaces prior history ([NATS API][nats-api], [NATS streams][nats-streams]).
- **Per-message TTL & delete markers (NATS 2.11+):** `allow_msg_ttl` (one-way opt-in) enables `Nats-TTL` (min `1s`, or `never`); `subject_delete_marker_ttl` (min `1s`, unsupported on Mirror Streams) emits `Nats-Marker-Reason` tombstones on expiry/delete/purge ([ADR-43][nats-adr-43], [ADR-48][nats-adr-48]).
- **Cardinality & storage limits:** Per-subject metadata is tracked in RAM; high subject cardinality with `max_msgs_per_subject: 1` causes heavy interior-delete churn, so `file` storage is recommended over `memory`, and short `max_age` + Postgres backfill avoids turning JetStream into an unbounded state store ([NATS streams][nats-streams]).

## Sources

- [Apache Kafka Documentation][kafka-docs] ([Compaction][kafka-compaction], [Topic Configs][kafka-delete-retention])
- [NATS JetStream Streams][nats-streams], [Wire API Reference][nats-api], [ADR-43][nats-adr-43], [ADR-48][nats-adr-48]
- [Netflix DBLog Blog][netflix-dblog], [DBLog Paper (arXiv:2010.12597)][dblog-paper], [Netflix AMP][netflix-amp]
- [Debezium Incremental Snapshots][debezium-incremental], [Debezium Signaling][debezium-signaling]
- [OpenSearch Index Aliases][opensearch-aliases], [Index Document API][opensearch-index], [Reindex API][opensearch-reindex]
- [DoorDash Indexing][doordash-indexing], [Airbnb Obliviate][airbnb-obliviate], [Uber DLM][uber-dlm], [Stripe Redaction][stripe-redaction]
- [Confluent Kafka & GDPR][confluent-gdpr], [Fowler Event-Driven][fowler-eda], [EIP Claim Check][eip-claim-check]
- [GDPR Article 17][gdpr-art17], [UK ICO Right to Erasure][ico-erasure], [CNIL Backups][cnil-backups]

[kafka-docs]: https://kafka.apache.org/documentation/
[kafka-compaction]: https://kafka.apache.org/documentation/#compaction
[kafka-delete-retention]: https://kafka.apache.org/documentation/#topicconfigs_delete.retention.ms
[nats-streams]: https://docs.nats.io/nats-concepts/jetstream/streams
[nats-api]: https://docs.nats.io/reference/reference-protocols/nats_api_reference
[nats-adr-43]: https://github.com/nats-io/nats-architecture-and-design/blob/main/adr/ADR-43.md
[nats-adr-48]: https://github.com/nats-io/nats-architecture-and-design/blob/main/adr/ADR-48.md
[netflix-dblog]: https://netflixtechblog.com/dblog-a-generic-change-data-capture-framework-69351fb9099b
[dblog-paper]: https://arxiv.org/abs/2010.12597
[debezium-incremental]: https://debezium.io/blog/2021/10/07/incremental-snapshots/
[debezium-signaling]: https://debezium.io/documentation/reference/stable/configuration/signalling.html
[opensearch-aliases]: https://opensearch.org/docs/latest/im-plugin/index-alias/
[opensearch-index]: https://opensearch.org/docs/latest/api-reference/document-apis/index-document/
[opensearch-reindex]: https://opensearch.org/docs/latest/im-plugin/reindex-data/
[doordash-indexing]: https://careersatdoordash.com/blog/building-faster-indexing-with-apache-kafka-and-elasticsearch/
[netflix-amp]: https://netflixtechblog.com/elasticsearch-indexing-strategy-in-asset-management-platform-amp-6d7b9b0b6e41
[airbnb-obliviate]: https://medium.com/airbnb-engineering/automating-data-protection-at-scale-part-3-3d648f8241d2
[uber-dlm]: https://www.uber.com/blog/evolution-of-data-lifecycle-management-at-uber/
[stripe-redaction]: https://docs.stripe.com/privacy-center/redaction
[confluent-gdpr]: https://www.confluent.io/blog/handling-gdpr-apache-kafka-comply-general-data-protection-regulation/
[fowler-eda]: https://martinfowler.com/articles/201701-event-driven.html
[eip-claim-check]: https://www.enterpriseintegrationpatterns.com/patterns/messaging/StoreInLibrary.html
[gdpr-art17]: https://gdpr-info.eu/art-17-gdpr/
[ico-erasure]: https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/individual-rights/right-to-erasure/
[cnil-backups]: https://www.cnil.fr/fr/le-droit-leffacement-supprimer-vos-donnees-en-ligne
