# Backend distributed interactions

Scope: backend cross-application communication, public event contracts, and delivery guarantees.

## Contracts

- Integration events announce committed facts. Asynchronous commands ask a known owner for future work. Use a synchronous call only when the caller needs the answer immediately.
- Keep facts you routinely need from another context in a local model fed by its events. Don't fetch them synchronously across applications. An exception needs an ADR covering coupling, timeout, failure, and unavailability behavior.
- Use choreography only for independent reactions the producer doesn't need to know about. An owned distributed outcome with required steps, branching, deadlines, retries, compensation, or inspectable progress needs a durably persisted process manager.
- Integration events carry the stable, purpose-specific public state consumers need to act on their own. Don't serialize internal models, storage details, or sensitive data without an explicit consumer need and lifecycle. Identify shared immutable assets by stable logical reference; object-storage adapters map it to provider, bucket, and key.
- All integration events use CloudEvents 1.0. Keep event occurrence (`source` + `id`), workflow correlation, direct causation, domain identity, and trace identity distinct. Retries and replay keep the occurrence identity.
- While WallpaperDB has no production or external consumers, a breaking integration-event change may update every producer, consumer, contract test, and retained outbox, stream, quarantine, or projection together. Once applications deploy independently or retained history must survive deployments, evolve schemas compatibly in place, and put breaking changes in a versioned event type supported for the complete replay horizon.

For translation into local models and ownership of persistence/assets, follow [backend architecture](project-organization.md#backend-architecture). For handling messages at the application boundary, follow [adapters](adapters.md#boundary-translation).

## Delivery reliability

- When a committed state change produces an integration event, persist both atomically through an outbox. Retried driving commands need their own idempotency identity.
- Every consumer effect is replay-safe. Use an atomic processed-event ledger when it can share the effect's transaction; otherwise use stable target identity, versioning, outcome verification, or durable workflow state.
- Never claim atomicity across independent resources. Represent cross-resource work as durable, independently replay-safe steps whose accepted and completed states are distinguishable and whose ambiguous outcomes can be retried or reconciled.
- Broker acknowledgement means the work is completed or durably accepted, never merely that processing started.
- Process independent entities concurrently across replicas. Serialize only within the smallest consistency boundary that needs it.
- Do not assume global, cross-subject, or effect-completion order. Add producer-owned per-entity versions, sequences, and durable gap handling only where reordering changes correctness. Complete snapshots may supersede intermediate versions; order-dependent deltas may not.
- Consumers classify delivery as completed or durably accepted, intentional no-op, transient retry, or permanent failure. Retries are finite and backed off. Permanent and exhausted failures are durably quarantined.
- Broker deduplication doesn't replace consumer idempotency. Don't claim exactly-once unless one transactional boundary covers the whole observable effect.

For event diagnostic fields, follow [observability](composition-and-operations.md#observability). For timeouts, in-flight work, and shutdown, follow [resource lifecycle](composition-and-operations.md#configuration-and-lifecycle). For NATS consumer selection, partitioning, acknowledgements, and retention, follow [NATS and JetStream](nats.md).
