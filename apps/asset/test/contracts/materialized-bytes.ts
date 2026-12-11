import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type {
  MaterializedBytesPort,
  MaterializedRendition,
} from '../../src/capabilities/sources/index.js';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function materializedBytesContract(
  classification: TestOptions,
  open: () => Promise<{ port: MaterializedBytesPort; close: () => Promise<unknown> }>
) {
  it(
    'keeps stored bytes immutable and reads them only when their length and digest match',
    classification,
    async () => {
      const f = await open();
      const bytes = new Uint8Array([5, 6, 7, 8, 9]);
      const changed = new Uint8Array([9, 8, 7, 6, 5]);
      const id = 'c'.repeat(64);
      const rendition: MaterializedRendition = {
        materializedId: id,
        sourceId: 'source',
        sourceDigest: '1'.repeat(64),
        profileRevision: 'sdr-hq-1',
        facts: {
          width: 1,
          height: 1,
          format: 'png',
          mimeType: 'image/png',
          byteLength: bytes.byteLength,
          digest: sha256(bytes),
          motion: 'static',
          range: 'sdr',
          gamut: 'srgb',
          depth: { kind: 'single', bits: 8 },
          alpha: 'opaque',
          orientation: 1,
        },
      };
      const read = async (value: MaterializedRendition, assetId = 'asset') => {
        const opened = await Effect.runPromise(f.port.read(assetId, value));
        try {
          const chunks: number[] = [];
          for await (const chunk of opened.bytes) chunks.push(...chunk);
          return chunks;
        } finally {
          await Effect.runPromise(opened.close());
        }
      };
      try {
        await expect(read(rendition)).rejects.toThrow();
        await Effect.runPromise(f.port.put('asset', id, bytes, sha256(bytes)));
        await Effect.runPromise(f.port.put('asset', id, bytes, sha256(bytes)));
        await expect(
          Effect.runPromise(f.port.put('asset', id, changed, sha256(changed)))
        ).rejects.toThrow();
        await expect(
          Effect.runPromise(f.port.put('asset', 'd'.repeat(64), changed, sha256(bytes)))
        ).rejects.toThrow();
        await expect(
          Effect.runPromise(f.port.put('asset', '../escape', bytes, sha256(bytes)))
        ).rejects.toThrow();
        expect(await read(rendition)).toEqual([5, 6, 7, 8, 9]);
        await expect(read(rendition, 'other-asset')).rejects.toThrow();
        await expect(
          read({ ...rendition, facts: { ...rendition.facts, byteLength: 4 } })
        ).rejects.toThrow();
        await expect(
          read({ ...rendition, facts: { ...rendition.facts, byteLength: 6 } })
        ).rejects.toThrow();
        await expect(
          read({ ...rendition, facts: { ...rendition.facts, digest: sha256(changed) } })
        ).rejects.toThrow();
      } finally {
        await f.close();
      }
    }
  );
}
