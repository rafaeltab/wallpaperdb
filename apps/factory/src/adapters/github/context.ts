import { AsyncLocalStorage } from 'node:async_hooks';
import { Context, Effect } from 'effect';
import type { Unavailable } from '@wallpaperdb/factory-capabilities/job';

// Promise-based Git orchestration must retain the caller's tracer, parent span
// and logger when it re-enters an Effect service. Each async operation is isolated.
const execution = new AsyncLocalStorage<Context.Context<never>>();
export function contextualPromise<A>(options: {
  try: (signal: AbortSignal) => Promise<A>;
  catch: (cause: unknown) => Unavailable;
}): Effect.Effect<A, Unavailable> {
  return Effect.contextWith((context) =>
    Effect.callback<A, Unavailable>((resume, signal) => {
      const pending = Promise.resolve().then(() =>
        execution.run(context, () => options.try(signal))
      );
      const settled = pending.then(
        (value) => resume(Effect.succeed(value)),
        (cause) => resume(Effect.fail(options.catch(cause)))
      );
      // Abort is cooperative: native filesystem work may still be settling.
      // Keep ownership until the underlying operation has actually finished.
      return Effect.promise(() => settled);
    })
  );
}
export function runInContext<A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal): Promise<A> {
  return Effect.runPromiseWith(execution.getStore() ?? Context.empty())(effect, { signal });
}

export function runSyncInContext<A, E>(effect: Effect.Effect<A, E>): A {
  return Effect.runSyncWith(execution.getStore() ?? Context.empty())(effect);
}
