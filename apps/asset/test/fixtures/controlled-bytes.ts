import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import {
  SourceFailure,
  type SourceBytesPort,
  type TemporaryPictureBytesPort,
} from '../../src/capabilities/sources/index.js';
export const controlledBytes = (): SourceBytesPort => controlledCandidateBytes().sources;

/** Stored bytes whose candidates can also hold a temporary picture and its crop. */
export function controlledCandidateBytes(): {
  readonly sources: SourceBytesPort;
  readonly temporary: TemporaryPictureBytesPort;
} {
  const stored = new Map<string, Uint8Array>();
  const write = (id: string, bytes: Uint8Array, digest: string) => {
    if (createHash('sha256').update(bytes).digest('hex') !== digest)
      throw new Error('Digest mismatch');
    const prior = stored.get(id);
    if (prior && !Buffer.from(prior).equals(bytes)) throw new Error('Immutable conflict');
    stored.set(id, bytes.slice());
  };
  const cropKey = (candidate: string) => `${candidate}/crop`;
  const sourceKey = (asset: string, source: string) => JSON.stringify([asset, source]);
  const open = (key: string) =>
    Effect.suspend(() => {
      const bytes = stored.get(key);
      if (!bytes)
        return Effect.fail(new SourceFailure({ operation: 'read', cause: null, missing: true }));
      let closed = false;
      let finish!: () => void;
      const ended = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return Effect.succeed({
        bytes: (async function* () {
          try {
            if (!closed) yield bytes.slice();
          } finally {
            closed = true;
            finish();
          }
        })(),
        close: () =>
          Effect.sync(() => {
            closed = true;
            finish();
          }),
        closed: Effect.promise(() => ended),
      });
    });
  const put = (key: string, bytes: Uint8Array, digest: string) =>
    Effect.try({
      try: () => write(key, bytes, digest),
      catch: (cause) => new SourceFailure({ operation: 'put', cause }),
    });
  return {
    sources: {
      put,
      prepare: (candidate, source, asset, facts, part) =>
        Effect.try({
          try: () => {
            const bytes = stored.get(part === 'crop' ? cropKey(candidate) : candidate);
            if (!bytes) throw new Error('Missing candidate');
            write(sourceKey(asset, source), bytes, facts.digest);
          },
          catch: (cause) => new SourceFailure({ operation: 'prepare', cause }),
        }),
      read: (source, asset) => open(sourceKey(asset, source)),
    },
    temporary: {
      read: open,
      putCrop: (candidate, bytes, digest) => put(cropKey(candidate), bytes, digest),
    },
  };
}
