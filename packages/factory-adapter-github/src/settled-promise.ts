import { Effect } from 'effect';
import { Unavailable } from '@wallpaperdb/factory-capabilities/job';

export function settledPromise<A>(options: {
  try: (signal: AbortSignal) => Promise<A>;
  catch: (cause: unknown) => Unavailable;
}): Effect.Effect<A, Unavailable> {
  return Effect.callback<A, Unavailable>((resume, signal) => {
    let pending: Promise<A>;
    try {
      pending = options.try(signal);
    } catch (cause) {
      resume(Effect.fail(options.catch(cause)));
      return;
    }
    const settled = pending.then(
      (value) => resume(Effect.succeed(value)),
      (cause) => resume(Effect.fail(options.catch(cause)))
    );
    // Abort is cooperative: native filesystem work may still be settling.
    // Keep ownership until the underlying operation has actually finished.
    return Effect.promise(() => settled);
  });
}

export function operationPromise<A>(
  operation: string,
  work: (signal: AbortSignal) => Promise<A>
): Effect.Effect<A, Unavailable> {
  return settledPromise({
    try: work,
    catch: (cause) => new Unavailable({ operation, cause }),
  });
}

export function normalizeUnavailable(operation: string) {
  return Effect.mapError((error: Unavailable) =>
    error.operation === operation ? error : new Unavailable({ operation, cause: error })
  );
}
