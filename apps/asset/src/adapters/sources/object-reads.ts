import type { Readable } from 'node:stream';
import { Effect } from 'effect';
import { SourceStorageError } from './storage-helpers.js';

/** Opens stored objects as streams. Each holds one storage transfer until its body closes, at the
 * latest when its lifetime has elapsed. */
export function objectReads({
  claim,
  get,
}: {
  readonly claim: () => () => void;
  readonly get: (key: string, signal: AbortSignal) => Promise<Readable>;
}) {
  return async (key: string, lifetimeMs: number, signal: AbortSignal) => {
    const release = claim();
    const deadline = Date.now() + lifetimeMs;
    let body: Readable;
    try {
      body = await get(key, AbortSignal.any([signal, AbortSignal.timeout(lifetimeMs)]));
    } catch (cause) {
      release();
      throw cause;
    }
    const timer = setTimeout(
      () => body.destroy(new SourceStorageError({ message: 'Source read lifetime elapsed' })),
      Math.max(1, deadline - Date.now())
    );
    timer.unref();
    body.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => {
      body.once('close', () => {
        clearTimeout(timer);
        release();
        resolve();
      });
    });
    return {
      bytes: body,
      closed: Effect.promise(() => closed),
      close: () =>
        Effect.sync(() => {
          body.destroy();
          release();
        }),
    };
  };
}
