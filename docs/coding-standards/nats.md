# Backend NATS and JetStream

Scope: backend NATS adapters and their JetStream publishers, consumers, subjects, and stream configuration. [Distributed interactions](distributed-interactions.md) also apply.

## Consumers and parallel work

- Use durable pull consumers for business processing. Workers doing the same processing share one durable consumer; each independent processing responsibility gets its own. [Consumers](https://github.com/nats-io/nats.docs/blob/master/nats-concepts/jetstream/consumers.md), [worker pools](https://docs.nats.io/learn/jetstream/worker-pool).
- Use explicit acknowledgements. Don't use ordered consumers for business processing; they are ephemeral and unacknowledged. [Ordered consumers](https://docs.nats.io/learn/jetstream/ordered-consumer).
- Bound pull batches, client buffering, and active handlers to processing capacity. `MaxAckPending` applies across all clients of one consumer, so size it for every worker replica. Ordinary parallel consumption doesn't need partitioning. [Pull limits](https://docs.nats.io/learn/jetstream/pull-consumers#the-two-fields-that-bound-a-pull).

## Processing in order by entity

- Where correctness requires per-entity or per-aggregate order, partition subjects deterministically by that stable key, and put the key in the subject tokens the transform uses. Route every event type that must be serialized together to the same partition. [Subject partitioning](https://docs.nats.io/learn/jetstream/subject-mapping#rewrite-subjects-on-the-way-in).
- The straightforward arrangement is one filtered durable pull consumer per partition and processing responsibility, shared by worker replicas, with explicit acknowledgements and `MaxAckPending = 1`. Unrelated keys in one partition wait for each other. [Partitioned consumer groups](https://nats.io/blog/orbit-partitioned-consumer-groups/).
- Worker replicas can change without changing the mapping, but partitions bound useful parallelism. Changing the partition count or key changes routing, and a transform does not rewrite retained messages. Plan for existing assignments, retained messages, and consumer filters before changing the mapping. [Subject-transform pitfalls](https://docs.nats.io/learn/jetstream/subject-mapping#pitfalls).
- `MaxAckPending = 1` doesn't lock external resources: an acknowledgement timeout can redeliver work while the earlier attempt still runs. Keep effects replay-safe. [Redelivery behavior](https://docs.nats.io/learn/jetstream/acknowledgment#pitfalls).

## Publishing

- Confirm `PubAck` before reporting a message stored or marking its outbox publication complete (`noFloatingPromises` catches unhandled publish promises). Check every result when publishing concurrently. A timeout leaves storage unknown. [Publishing](https://docs.nats.io/learn/jetstream/publishing).
- Give retryable publications a stable `Nats-Msg-Id` and reuse it on retry. Derive it from the event's `source` and `id` so producers can't collide. [Duplicate suppression](https://docs.nats.io/learn/jetstream/publishing#avoiding-duplicate-writes).

## Acknowledgements, retry, and quarantine

- Set the acknowledgement deadline to cover processing, including time messages spend buffered after delivery. Send in-progress acknowledgements while legitimate long-running work continues. [Acknowledgement timers](https://docs.nats.io/learn/jetstream/acknowledgment#backoff-a-growing-delay-between-attempts).
- For delayed retries, use `nak(delay)` rather than consumer `BackOff`. A bare `nak()` redelivers immediately, and `BackOff` only governs acknowledgement timeouts. [Delayed negative acknowledgements](https://docs.nats.io/learn/jetstream/acknowledgment#negative-ack-with-a-delay).
- Don't rely on `MaxDeliver` or `term()` to end retries. Neither creates a dead-letter queue, and a message that hits `MaxDeliver` stops silently. Count deliveries in the handler and quarantine there, including messages the handler can't decode. Confirm the quarantine publication's `PubAck` before acknowledging. [Acknowledgement behavior](https://docs.nats.io/learn/jetstream/acknowledgment).

## Retention and replay

- Use `LimitsPolicy` when history must outlive acknowledgements for late consumers or replay. Size age, count, and byte limits to the required replay horizon. [Retention policies](https://docs.nats.io/learn/jetstream/retention-policies).
- Don't use `InterestPolicy` or `WorkQueuePolicy` for streams that need replay or independent fan-out over the same subjects.
- Choose the discard policy deliberately: `DiscardOld` evicts older, possibly unprocessed messages; `DiscardNew` rejects publications when the stream is full. [Stream limits](https://github.com/nats-io/nats.docs/blob/master/nats-concepts/jetstream/streams.md).

## Shutdown

- Before closing the connection, let in-flight handlers finish and acknowledge within the [lifecycle bound](composition-and-operations.md#configuration-and-lifecycle), and await outstanding publication results. Drain does not acknowledge JetStream work, and flush does not confirm storage. [Drain and shutdown](https://docs.nats.io/learn/resilient-clients/drain-and-shutdown).
