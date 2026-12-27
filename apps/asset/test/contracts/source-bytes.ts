import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type { SourceBytesPort } from '../../src/capabilities/sources/index.js';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function content(opening: ReturnType<SourceBytesPort['read']>) {
  const opened = await Effect.runPromise(opening);
  try {
    const chunks: number[] = [];
    for await (const chunk of opened.bytes) chunks.push(...chunk);
    return chunks;
  } finally {
    await Effect.runPromise(opened.close());
  }
}

export function sourceBytesContract(
  classification: TestOptions,
  open: () => Promise<{ port: SourceBytesPort; close: () => Promise<unknown> }>
) {
  it(
    'preserves immutable replay, rejects changed identities and verifies supplied digests',
    classification,
    async () => {
      const f = await open();
      const bytes = new Uint8Array([1, 2, 3, 4]);
      const digest = sha256(bytes);
      const changed = new Uint8Array([4, 3, 2, 1]);
      const facts = {
        width: 2,
        height: 2,
        model: 'sdr-png',
        mimeType: 'image/png',
        byteLength: 4,
        digest,
      };
      try {
        await Effect.runPromise(f.port.put('candidate', bytes, digest));
        await Effect.runPromise(f.port.put('candidate', bytes, digest));
        await expect(
          Effect.runPromise(f.port.put('candidate', changed, sha256(changed)))
        ).rejects.toThrow();
        await expect(
          Effect.runPromise(f.port.put('bad-digest', changed, digest))
        ).rejects.toThrow();
        await Effect.runPromise(f.port.prepare('candidate', 'source', 'asset', facts));
        await Effect.runPromise(f.port.prepare('candidate', 'source', 'asset', facts));
        await expect(
          Effect.runPromise(
            f.port.prepare('candidate', 'bad-source', 'asset', { ...facts, digest: '0'.repeat(64) })
          )
        ).rejects.toThrow();
        await Effect.runPromise(f.port.put('other', changed, sha256(changed)));
        await expect(
          Effect.runPromise(
            f.port.prepare('other', 'source', 'asset', { ...facts, digest: sha256(changed) })
          )
        ).rejects.toThrow();
        await expect(Effect.runPromise(f.port.read('source', 'other-asset'))).rejects.toMatchObject(
          { missing: true }
        );
        expect(await content(f.port.read('source', 'asset'))).toEqual([1, 2, 3, 4]);
      } finally {
        await f.close();
      }
    }
  );

  it(
    'keeps a temporary picture and its crop apart, and makes the Source from the crop',
    classification,
    async () => {
      const f = await open();
      const original = new Uint8Array([1, 2, 3, 4, 5]);
      const crop = new Uint8Array([6, 7, 8]);
      const facts = {
        width: 2,
        height: 2,
        model: 'hdr-pq-avif',
        mimeType: 'image/avif',
        byteLength: crop.byteLength,
        digest: sha256(crop),
      };
      const prepare = (candidate: string, part?: 'crop') =>
        Effect.runPromise(
          f.port.prepare(candidate, `source-of-${candidate}`, 'asset', facts, part)
        );
      try {
        await expect(content(f.port.readCandidate('absent'))).rejects.toMatchObject({
          missing: true,
        });
        await Effect.runPromise(f.port.put('temporary', original, sha256(original)));
        await expect(prepare('temporary', 'crop')).rejects.toThrow();

        await expect(
          Effect.runPromise(f.port.put('temporary', crop, sha256(original), 'crop'))
        ).rejects.toThrow();
        await Effect.runPromise(f.port.put('temporary', crop, sha256(crop), 'crop'));
        await Effect.runPromise(f.port.put('temporary', crop, sha256(crop), 'crop'));
        await expect(
          Effect.runPromise(f.port.put('temporary', original, sha256(original), 'crop'))
        ).rejects.toThrow();

        expect(await content(f.port.readCandidate('temporary'))).toEqual([...original]);
        await expect(prepare('temporary')).rejects.toThrow();
        await prepare('temporary', 'crop');
        expect(await content(f.port.read('source-of-temporary', 'asset'))).toEqual([...crop]);
      } finally {
        await f.close();
      }
    }
  );
}
