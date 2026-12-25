import { domainEventRetention } from '@wallpaperdb/events';
import { Effect } from 'effect';
import type { JetStreamManager } from 'nats';
import { broker, BrokerError } from './broker.js';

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
