import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type {
  MaterializedBytesPort,
  MaterializedRendition,
} from '../../src/capabilities/sources/index.js';
import { storedOutput } from '../fixtures/materialized.js';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const bytes = new Uint8Array([5, 6, 7, 8, 9]);
const changed = new Uint8Array([9, 8, 7, 6, 5]);

function rendition(materializedId: string): MaterializedRendition {
  return storedOutput({
    materializedId,
    sourceId: 'source',
    sourceDigest: '1'.repeat(64),
    bytes,
    width: 1,
    height: 1,
    format: 'png',
  });
}

export function materializedBytesContract(
  classification: TestOptions,
  open: () => Promise<{ port: MaterializedBytesPort; close: () => Promise<unknown> }>
) {
  const scenario = (name: string, body: (port: MaterializedBytesPort) => Promise<void>) =>
    it(name, classification, async () => {
      const f = await open();
      try {
        await body(f.port);
      } finally {
        await f.close();
      }
    });
  const read = async (
    port: MaterializedBytesPort,
    value: MaterializedRendition,
    assetId = 'asset'
  ) => {
    const opened = await Effect.runPromise(port.read(assetId, value));
    try {
      const chunks: number[] = [];
      for await (const chunk of opened.bytes) chunks.push(...chunk);
      return chunks;
    } finally {
      await Effect.runPromise(opened.close());
    }
  };
  const failure = (effect: Effect.Effect<unknown, unknown>) =>
    Effect.runPromise(Effect.flip(effect));
  const readFailure = (
    port: MaterializedBytesPort,
    value: MaterializedRendition,
    assetId = 'asset'
  ) => failure(port.read(assetId, value).pipe(Effect.flatMap((body) => body.close())));
  const sourceFailure = { _tag: 'SourceFailure' };

  scenario('reads stored bytes whose length and digest match their facts', async (port) => {
    const value = rendition('c'.repeat(64));
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    expect(await read(port, value)).toEqual([5, 6, 7, 8, 9]);
  });

  scenario('fails reading bytes that were never stored', async (port) => {
    expect(await readFailure(port, rendition('0'.repeat(64)))).toMatchObject(sourceFailure);
  });

  scenario('replays an identical put and keeps the first bytes on a changed one', async (port) => {
    const value = rendition('1'.repeat(64));
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    expect(
      await failure(port.put('asset', value.materializedId, changed, sha256(changed)))
    ).toMatchObject(sourceFailure);
    expect(await read(port, value)).toEqual([5, 6, 7, 8, 9]);
  });

  scenario('rejects a put whose bytes differ from their digest', async (port) => {
    expect(await failure(port.put('asset', 'd'.repeat(64), changed, sha256(bytes)))).toMatchObject(
      sourceFailure
    );
    expect(await readFailure(port, rendition('d'.repeat(64)))).toMatchObject(sourceFailure);
  });

  scenario('rejects identities that are not 64 lowercase hexadecimal characters', async (port) => {
    expect(await failure(port.put('asset', '../escape', bytes, sha256(bytes)))).toMatchObject(
      sourceFailure
    );
    expect(await readFailure(port, rendition('../escape'))).toMatchObject(sourceFailure);
  });

  scenario('scopes stored bytes to their Asset', async (port) => {
    const value = rendition('2'.repeat(64));
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    expect(await readFailure(port, value, 'other-asset')).toMatchObject(sourceFailure);
  });

  scenario('fails reading stored bytes shorter or longer than their facts', async (port) => {
    const value = rendition('3'.repeat(64));
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    for (const byteLength of [4, 6])
      expect(
        await readFailure(port, { ...value, facts: { ...value.facts, byteLength } })
      ).toMatchObject(sourceFailure);
  });

  scenario('fails reading stored bytes whose digest differs from their facts', async (port) => {
    const value = rendition('4'.repeat(64));
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    expect(
      await readFailure(port, { ...value, facts: { ...value.facts, digest: sha256(changed) } })
    ).toMatchObject(sourceFailure);
  });

  scenario('discards a retired output so the same identity can be put again', async (port) => {
    const value = rendition('a'.repeat(64));
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    await Effect.runPromise(port.discard('asset', value.materializedId));
    await Effect.runPromise(port.discard('asset', value.materializedId));
    expect(await readFailure(port, value)).toMatchObject(sourceFailure);
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    expect(await read(port, value)).toEqual([5, 6, 7, 8, 9]);
  });

  scenario('keeps a reclaimed fence when an output is discarded', async (port) => {
    const value = rendition('b'.repeat(64));
    await Effect.runPromise(port.put('asset', value.materializedId, bytes, sha256(bytes)));
    await Effect.runPromise(port.reclaim('asset', value.materializedId));
    await Effect.runPromise(port.discard('asset', value.materializedId));
    expect(
      await failure(port.put('asset', value.materializedId, bytes, sha256(bytes)))
    ).toMatchObject(sourceFailure);
  });
}
