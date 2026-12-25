import { domainEventRetention } from '@wallpaperdb/events';
import { Data, Effect } from 'effect';
import { DiscardPolicy, StorageType, type JetStreamManager } from 'nats';
import { broker, BrokerError, notFound } from './broker.js';
import { quarantineMessageBytes } from './message-budget.js';

const quarantineMaxAge = 14 * 24 * 60 * 60 * 1_000_000_000;

class QuarantineRetentionError extends Data.TaggedError('QuarantineRetentionError')<{
  readonly stream: string;
  readonly maxAge: number;
  readonly minimumMaxAge: number;
}> {}

/** Limits a stream created before the limit existed. A shorter limit refuses startup; a longer
 * operator-chosen limit warns and stays. */
export const ensureQuarantine = Effect.fn('catalogue.events.ensureQuarantine')(function* (
  manager: JetStreamManager,
  options: { readonly quarantineStream?: string; readonly quarantineSubject?: string }
) {
  const name = options.quarantineStream ?? 'GATEWAY_QUARANTINE';
  const quarantine = yield* broker('inspect quarantine', () => manager.streams.info(name)).pipe(
    Effect.catchIf(
      (error) => notFound(error.cause),
      () =>
        broker('create quarantine', () =>
          manager.streams.add({
            name,
            subjects: [options.quarantineSubject ?? 'gateway.quarantine'],
            storage: StorageType.File,
            discard: DiscardPolicy.New,
            max_msg_size: quarantineMessageBytes,
            max_age: quarantineMaxAge,
          })
        )
    )
  );
  if (quarantine.config.max_age === 0)
    yield* broker('limit quarantine retention', () =>
      manager.streams.update(name, { max_age: quarantineMaxAge })
    );
  else if (quarantine.config.max_age < quarantineMaxAge) {
    yield* Effect.logError('Quarantine stream age limit is shorter than 14 days', {
      stream: name,
      maxAgeNs: quarantine.config.max_age,
      minimumMaxAgeNs: quarantineMaxAge,
      cause: 'quarantine-retention-too-short',
    });
    return yield* new QuarantineRetentionError({
      stream: name,
      maxAge: quarantine.config.max_age,
      minimumMaxAge: quarantineMaxAge,
    });
  } else if (quarantine.config.max_age > quarantineMaxAge)
    yield* Effect.logWarning('Quarantine stream age limit exceeds 14 days', {
      stream: name,
      maxAgeNs: quarantine.config.max_age,
      expectedMaxAgeNs: quarantineMaxAge,
    });
});

/** A stream that forgets events too early can lose a deletion, so Gateway doesn't start on it. */
export const checkEventRetention = Effect.fn('catalogue.events.check-retention')(function* (
  manager: JetStreamManager,
  stream: string
) {
  const { config } = yield* broker('inspect stream', () => manager.streams.info(stream));
  const retention = domainEventRetention(config);
  if (retention.state === 'shorter')
    return yield* new BrokerError({
      operation: 'check event retention',
      cause: retention.message,
      diagnostic: {
        dependency: 'nats',
        operation: 'check-event-retention',
        code: 'EVENT_RETENTION_TOO_SHORT',
        stream,
        remediation: retention.message,
      },
    });
  if (retention.state === 'longer')
    yield* Effect.logWarning(retention.message, retention.attributes);
});
