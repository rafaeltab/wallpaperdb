import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeStored } from '../src/adapters/image/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
  SourceFailure,
  type MaterializedRendition,
  type RenditionProcessingJob,
  type StoredProfile,
} from '../src/capabilities/sources/index.js';
import { controlledMaterializedBytes } from './fixtures/controlled-sources.js';
import { storedOutput } from './fixtures/materialized.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const size = 64;
const sources = new Map<string, Buffer>();
const storedInputs = new Map<string, Uint8Array>();
const stagingDirs: string[] = [];
afterEach(async () => {
  await Promise.all(stagingDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function withProcessor(job: RenditionProcessingJob) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'materialized-encoding-'));
  stagingDirs.push(stagingDir);
  const runtime = ManagedRuntime.make(
    renditionProcessorLayer({ timeoutMs: 60000, stagingDir }).pipe(
      Layer.provide(
        Layer.mergeAll(
          nativeWorkLayer(),
          Layer.succeed(SourceBytes, {
            put: () => Effect.die('unused'),
            readCandidate: () => Effect.die('unused'),
            prepare: () => Effect.die('unused'),
            read: (sourceId) => {
              const body = sources.get(sourceId);
              return body
                ? Effect.succeed({
                    bytes: (async function* () {
                      yield body;
                    })(),
                    close: () => Effect.void,
                    closed: Effect.void,
                  })
                : Effect.fail(new SourceFailure({ operation: 'read-original', cause: null }));
            },
          }),
          Layer.succeed(MaterializedBytes, controlledMaterializedBytes(storedInputs))
        )
      )
    )
  );
  try {
    return await runtime.runPromise(
      Effect.gen(function* () {
        const result = yield* (yield* RenditionProcessor).process(job);
        if (result.kind !== 'processed') throw new Error('Expected output');
        const chunks: Uint8Array[] = [];
        yield* Effect.promise(async () => {
          for await (const chunk of result.bytes) chunks.push(chunk);
        });
        const raw = yield* Effect.promise(() =>
          sharp(Buffer.concat(chunks)).removeAlpha().raw().toBuffer()
        );
        return { facts: result.facts, raw };
      })
    );
  } finally {
    await runtime.dispose();
  }
}

/** A static opaque 8-bit sRGB job from an RGB Source, optionally through a stored input. */
async function job(
  raw: Buffer,
  output: { format: 'png' | 'avif' | 'gif'; width: number; height: number },
  options: { storedProfile?: StoredProfile; input?: MaterializedRendition } = {}
): Promise<RenditionProcessingJob> {
  const body = await sharp(raw, { raw: { width: size, height: size, channels: 3 } })
    .png()
    .toBuffer();
  const sourceId = `source-${createHash('sha256').update(body).digest('hex').slice(0, 8)}`;
  sources.set(sourceId, body);
  return {
    assetId: 'asset_encoding',
    sourceId,
    sourceFacts: {
      model: 'sdr-png',
      mimeType: 'image/png',
      width: size,
      height: size,
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
      hasAlpha: false,
      orientation: 1,
    },
    path: 'convert',
    format: output.format,
    mimeType: `image/${output.format}`,
    width: output.width,
    height: output.height,
    framing: 'proportional',
    contentWidth: output.width,
    contentHeight: output.height,
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    maxOutputBytes: 64 * 1024 * 1024,
    readExpiresAt: Date.now() + 60000,
    ...options,
  };
}

/** Per-pixel noise, which on-request AVIF quality visibly loses. */
function noise() {
  const raw = Buffer.alloc(size * size * 3);
  let seed = 7;
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = (seed >> 16) & 255;
  }
  return raw;
}

/** One-pixel red and blue columns: two colors that any palette keeps. */
function columns() {
  const raw = Buffer.alloc(size * size * 3);
  for (let i = 0; i < size * size; i++) raw.set(i % 2 === 0 ? [220, 30, 30] : [30, 30, 220], i * 3);
  return raw;
}

function psnrDb(output: Buffer, reference: Buffer) {
  let squared = 0;
  for (let i = 0; i < reference.length; i++)
    squared += ((output[i] ?? 0) - (reference[i] ?? 0)) ** 2;
  return squared === 0 ? Infinity : 10 * Math.log10((255 * 255 * reference.length) / squared);
}

describe('Materialized encoding profiles', drivenAdapterIntegrationTests, () => {
  it('stores AVIF at maximum quality as opaque 8-bit output, unlike on-request AVIF', async () => {
    const raw = noise();
    const target = { format: 'avif', width: size, height: size } as const;
    const stored = await withProcessor(await job(raw, target, { storedProfile: 'sdr-hq-2' }));
    const onRequest = await withProcessor(await job(raw, target));
    expect(stored.facts).toMatchObject({
      format: 'avif',
      alpha: 'opaque',
      depth: { kind: 'single', bits: 8 },
    });
    expect(psnrDb(stored.raw, raw)).toBeGreaterThan(48);
    expect(psnrDb(onRequest.raw, raw)).toBeLessThan(40);
  });

  it('stores GIF with a palette that keeps every Source color', async () => {
    const raw = columns();
    const stored = await withProcessor(
      await job(raw, { format: 'gif', width: size, height: size }, { storedProfile: 'sdr-hq-2' })
    );
    expect(stored.facts).toMatchObject({ format: 'gif', alpha: 'opaque' });
    expect(psnrDb(stored.raw, raw)).toBe(Infinity);
  });

  it('runs on the native build the stored profiles and their reuse evidence were measured on', () => {
    // A different build changes stored bytes: measure again and add a profile revision.
    expect(sharp.versions).toMatchObject({
      sharp: '0.33.5',
      vips: '8.15.3',
      mozjpeg: '4.1.5',
      spng: '0.7.4',
      webp: '1.4.0',
      aom: '3.9.1',
      heif: '1.18.2',
      cgif: '0.4.1',
      imagequant: '2.4.1',
    });
  });

  it('stores sdr-hq-1 JPEG with full chroma and PNG and WebP losslessly', async () => {
    const image = () => sharp(noise(), { raw: { width: size, height: size, channels: 3 } });
    const jpg = await encodeStored(image(), 'jpg', 'sdr-hq-1').toBuffer();
    expect(await sharp(jpg).metadata()).toMatchObject({
      format: 'jpeg',
      chromaSubsampling: '4:4:4',
    });
    for (const format of ['png', 'webp'] as const) {
      const bytes = await encodeStored(image(), format, 'sdr-hq-1').toBuffer();
      expect(psnrDb(await sharp(bytes).removeAlpha().raw().toBuffer(), noise())).toBe(Infinity);
    }
  });

  it('refuses to encode a format outside the profile', () => {
    expect(() => encodeStored(sharp(columns()), 'avif', 'sdr-hq-1')).toThrow(
      'The sdr-hq-1 profile does not encode avif'
    );
  });

  it.each(['avif', 'gif'] as const)(
    'decodes a stored %s input in place of the Source',
    async (format) => {
      const raw = Buffer.alloc(size * size * 3);
      for (let i = 0; i < size * size; i++) raw.set([0x33, 0x66, 0xcc], i * 3);
      const half = size / 2;
      const bytes = await encodeStored(
        sharp(raw, { raw: { width: size, height: size, channels: 3 } }),
        format,
        'sdr-hq-2'
      ).toBuffer();
      const materializedId = createHash('sha256').update(bytes).digest('hex');
      storedInputs.set(`asset_encoding/${materializedId}`, bytes);
      const reuse = await job(raw, { format: 'png', width: half, height: half });
      const input = {
        ...storedOutput({
          materializedId,
          sourceId: reuse.sourceId,
          sourceDigest: reuse.sourceFacts.digest,
          bytes,
          width: size,
          height: size,
          format,
        }),
        profileRevision: 'sdr-hq-2',
      };
      // Only the stored input can satisfy this job.
      sources.delete(reuse.sourceId);
      const output = await withProcessor({ ...reuse, input });
      expect(output.facts).toMatchObject({
        width: half,
        height: half,
        format: 'png',
        alpha: 'opaque',
        depth: { kind: 'single', bits: 8 },
      });
      expect([...output.raw.subarray(0, 3)].map((value) => Math.round(value / 8))).toEqual(
        [0x33, 0x66, 0xcc].map((value) => Math.round(value / 8))
      );
    }
  );
});
