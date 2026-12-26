import { Effect, Schedule } from 'effect';
import { SearchRequestError } from './conditional-write.js';
import { storageError } from './documents.js';

const rejected = (error: unknown) => {
  if (!(error instanceof SearchRequestError)) return false;
  const response = storageError(error.cause);
  return response._tag === 'Some' && [429, 503].includes(response.value.meta.statusCode);
};

/** OpenSearch rejects requests while its heap is nearly full, which often passes within a moment.
 * Only for reads: a rejected write may have been stored. */
export const retryRejectedRead = <T, E>(read: Effect.Effect<T, E>): Effect.Effect<T, E> =>
  Effect.retry(read, {
    times: 3,
    schedule: Schedule.jittered(Schedule.spaced('150 millis')),
    while: rejected,
  });
