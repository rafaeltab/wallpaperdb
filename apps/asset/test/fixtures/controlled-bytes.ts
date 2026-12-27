import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { SourceFailure, type SourceBytesPort } from '../../src/capabilities/sources/index.js';

/** Stored bytes owning candidate inputs, cropped canonical bytes and accepted Source bytes. */
export function controlledBytes(): SourceBytesPort {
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
  return {
    put: (candidate, bytes, digest, part) =>
      Effect.try({
        try: () => write(part === 'crop' ? cropKey(candidate) : candidate, bytes, digest),
        catch: (cause) => new SourceFailure({ operation: 'put', cause }),
      }),
    readCandidate: (candidate) => open(candidate),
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
  };
}
