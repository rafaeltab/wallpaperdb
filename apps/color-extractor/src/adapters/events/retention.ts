import { domainEventRetention } from '@wallpaperdb/events';
import { Effect } from 'effect';
import { ExtractionUnavailable } from '../../capabilities/extraction/index.js';
import { broker } from './broker-operation.js';
import type { NatsBroker } from './broker.js';

/** A stream that forgets events too early can lose a deletion, so no consumer starts on it. */
export const checkEventRetention = Effect.fnUntraced(function* (
  { manager }: NatsBroker,
  stream: string
) {
  const { config } = yield* broker('inspect-event-stream', () => manager.streams.info(stream));
  const retention = domainEventRetention(config);
  if (retention.state === 'shorter') {
    yield* Effect.logError(retention.message, {
      ...retention.attributes,
      cause: retention.message,
    });
    return yield* Effect.fail(
      new ExtractionUnavailable({ operation: 'check-event-retention', cause: retention.message })
    );
  }
  if (retention.state === 'longer')
    yield* Effect.logWarning(retention.message, retention.attributes);
});
