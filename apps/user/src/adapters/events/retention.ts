import { domainEventRetention } from '@wallpaperdb/events';
import { Effect } from 'effect';
import { MaintenanceFailure } from '../../capabilities/maintenance/index.js';
import { broker, type EventsBroker } from './broker.js';

/** A stream that forgets events too early can lose a deletion, so User doesn't start on it. */
export const checkEventRetention = Effect.fnUntraced(function* (
  { manager }: EventsBroker,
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
      new MaintenanceFailure({ operation: 'check-event-retention', cause: retention.message })
    );
  }
  if (retention.state === 'longer')
    yield* Effect.logWarning(retention.message, retention.attributes);
});
