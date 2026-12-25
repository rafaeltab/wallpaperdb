import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { expect, it, type TestOptions } from 'vitest';
import type {
  SourceBytesPort,
  TemporaryPictureBytesPort,
} from '../../src/capabilities/sources/index.js';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const original = new Uint8Array([1, 2, 3, 4, 5]);
const crop = new Uint8Array([6, 7, 8]);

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

export function temporaryPictureBytesContract(
  classification: TestOptions,
  open: () => Promise<{
    sources: SourceBytesPort;
    temporary: TemporaryPictureBytesPort;
    close: () => Promise<unknown>;
  }>
) {
  it(
    'keeps a temporary picture and its crop apart, and makes the Source from the crop',
    classification,
    async () => {
      const f = await open();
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
          f.sources.prepare(candidate, `source-of-${candidate}`, 'asset', facts, part)
        );
      try {
        await expect(content(f.temporary.read('absent'))).rejects.toMatchObject({ missing: true });
        await Effect.runPromise(f.sources.put('temporary', original, sha256(original)));
        await expect(prepare('temporary', 'crop')).rejects.toThrow();

        await expect(
          Effect.runPromise(f.temporary.putCrop('temporary', crop, sha256(original)))
        ).rejects.toThrow();
        await Effect.runPromise(f.temporary.putCrop('temporary', crop, sha256(crop)));
        await Effect.runPromise(f.temporary.putCrop('temporary', crop, sha256(crop)));
        await expect(
          Effect.runPromise(f.temporary.putCrop('temporary', original, sha256(original)))
        ).rejects.toThrow();

        expect(await content(f.temporary.read('temporary'))).toEqual([...original]);
        await expect(prepare('temporary')).rejects.toThrow();
        await prepare('temporary', 'crop');
        expect(await content(f.sources.read('source-of-temporary', 'asset'))).toEqual([...crop]);
      } finally {
        await f.close();
      }
    }
  );
}
