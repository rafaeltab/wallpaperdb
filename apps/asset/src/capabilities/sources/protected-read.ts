import { Clock, Effect, type Scope } from 'effect';
import type { SourceBytesPort, SourceFailure } from './contract.js';

/** Reads whose recorded protection fences byte cleanup for one finite, non-renewable lifetime. */
export function protectedReads(options: {
  readonly releaseRead: (readId: string) => Effect.Effect<void, SourceFailure>;
  readonly storage: SourceBytesPort;
  readonly lifetimeMs: number;
  readonly scope: Scope.Scope;
}) {
  const { storage, lifetimeMs, scope } = options;
  const release = (readId: string) =>
    options.releaseRead(readId).pipe(
      Effect.catch((error) =>
        Effect.logError('Read protection release remains bounded by its recorded expiry', {
          operation: error.operation,
          cause: error.cause,
        })
      )
    );
  return {
    release,
    protection: (readId: string, sourceId: string, startedAt: number) => ({
      readId,
      sourceId,
      expiresAt: new Date(startedAt + lifetimeMs).toISOString(),
    }),
    /** Opens recorded read-protected bytes, or yields undefined once the finite reservation
     * expired. The reservation is released when the stream closes or opening fails. */
    open: Effect.fnUntraced(function* (
      readId: string,
      assetId: string,
      sourceId: string,
      startedAt: number
    ) {
      const released = release(readId);
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      if (elapsed >= lifetimeMs) {
        yield* released;
        return undefined;
      }
      const opened = yield* storage
        .read(sourceId, assetId, Math.min(lifetimeMs, lifetimeMs - elapsed))
        .pipe(Effect.onError(() => released));
      if ((yield* Clock.currentTimeMillis) >= startedAt + lifetimeMs) {
        yield* opened.close().pipe(Effect.ensuring(released));
        return undefined;
      }
      yield* opened.closed.pipe(Effect.ensuring(released), Effect.forkIn(scope));
      return {
        bytes: opened.bytes,
        close: () => opened.close().pipe(Effect.ensuring(released)),
      };
    }),
  };
}
