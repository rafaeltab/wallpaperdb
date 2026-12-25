import { Effect, Exit, type Schema, Semaphore } from 'effect';
import type { SearchRequestError } from './conditional-write.js';

type RefreshError = SearchRequestError | Schema.SchemaError;
/** Sends one write, which is searchable at once when it includes its own refresh. */
type Send<E> = (refresh: boolean) => Effect.Effect<boolean, E>;

/** Makes each wallpaper write searchable before it succeeds, sharing refreshes under load. */
export function wallpaperWrites(refresh: Effect.Effect<void, RefreshError>) {
  const refreshing = Semaphore.makeUnsafe(1);
  // The search server buffers every field of a utility bank until a refresh. Parallel banks trip
  // its circuit breaker at a 512 MB heap and fail reads too.
  const colorWrites = Semaphore.makeUnsafe(1);
  let started = 0;
  let latest: { readonly number: number; readonly exit: Exit.Exit<void, RefreshError> } = {
    number: 0,
    exit: Exit.void,
  };
  let active = 0;

  /** Succeeds after a refresh that started later than this call. */
  const refreshed = Effect.suspend(() => {
    const needed = started + 1;
    return refreshing.withPermit(
      Effect.suspend(() => {
        if (latest.number >= needed) return latest.exit;
        const number = ++started;
        return Effect.exit(refresh).pipe(
          Effect.flatMap((exit) => {
            latest = { number, exit };
            return exit;
          })
        );
      })
    );
  });

  const share = <E>(send: Send<E>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => ++active),
      // A write that would not share its refresh saves the round trip.
      (writers) =>
        writers === 1
          ? send(true)
          : Effect.tap(send(false), (written) => (written ? refreshed : Effect.void)),
      () => Effect.sync(() => active--)
    );

  return {
    refreshed,
    commit: <E>(document: object, send: Send<E>) =>
      'colorSnapshot' in document && document.colorSnapshot !== undefined
        ? colorWrites.withPermit(send(true))
        : share(send),
  };
}
