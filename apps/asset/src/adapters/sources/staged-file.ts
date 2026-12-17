import { createReadStream, type ReadStream } from 'node:fs';
import { Effect } from 'effect';

/** Serves a staged file once; closing, finishing or failing the read runs `cleanup` exactly once. */
export function stagedFile(path: string, cleanup: () => Promise<void>) {
  let stream: ReadStream | undefined;
  let done = false;
  let cleaned: Promise<void> | undefined;
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const close = () => {
    cleaned ??= (async () => {
      done = true;
      stream?.destroy();
      await cleanup();
      finish();
    })();
    return cleaned;
  };
  const bytes: AsyncIterable<Uint8Array> = {
    async *[Symbol.asyncIterator]() {
      if (done) return;
      stream = createReadStream(path);
      try {
        for await (const chunk of stream) {
          const buffer: Buffer = chunk;
          yield buffer;
        }
      } finally {
        await close();
      }
    },
  };
  return {
    bytes,
    /** Promise form for shutdown finalizers that track open files. */
    closeNow: close,
    close: () => Effect.promise(close),
    closed: Effect.promise(() => closed),
  };
}
