import { Effect } from 'effect';
import { ExtractionUnavailable } from '../../capabilities/extraction/index.js';

export function broker<A>(operation: string, run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => new ExtractionUnavailable({ operation, cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logError('Color extraction broker operation failed', { operation, cause: error.cause })
    )
  );
}
