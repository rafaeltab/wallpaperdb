/**
 * Repeatable fidelity measurement of stored-input reuse against direct Source processing.
 *
 * Generates admitted wallpaper Sources with grainy and smooth content, stores full-frame
 * `sdr-hq-1` Materialized inputs from them, then runs the production rendition processor
 * (isolated child, foreground native lane) for the same request from the Source and from each
 * stored input. Both outputs are compared with the unencoded direct resize of the Source.
 * The worst result per stored format, output format and geometry is the evidence that
 * `src/capabilities/sources/rendition-reuse.ts` records for the configured quality gate.
 * Run with `make run PACKAGE=asset SCRIPT=measure:reuse`.
 */
import { createHash } from 'node:crypto';
import { availableParallelism, cpus, totalmem } from 'node:os';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { encodeSdrHq1, nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  initialRenditionLimits,
  MaterializedBytes,
  type MaterializedRendition,
  type RenditionFormat,
  type RenditionProcessingJob,
  RenditionProcessor,
  SourceBytes,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';

type Stored = 'jpg' | 'png' | 'webp';
const objects = new Map<string, Buffer>();
const body = (key: string) =>
  Effect.sync(() => {
    const bytes = objects.get(key);
    if (!bytes) throw new Error(`Missing fixture ${key}`);
    return {
      bytes: (async function* () {
        yield bytes;
      })(),
      close: () => Effect.void,
      closed: Effect.void,
    };
  });
const runtime = ManagedRuntime.make(
  renditionProcessorLayer({ timeoutMs: 600000 }).pipe(
    Layer.provide(
      Layer.mergeAll(
        nativeWorkLayer(),
        Layer.succeed(SourceBytes, {
          put: () => Effect.die('unused'),
          prepare: () => Effect.die('unused'),
          read: (sourceId) => body(sourceId),
        }),
        Layer.succeed(MaterializedBytes, {
          put: () => Effect.die('unused'),
          reclaim: () => Effect.die('unused'),
          discard: () => Effect.die('unused'),
          read: (_assetId, stored) => body(stored.materializedId),
        })
      )
    )
  )
);

const mimeByFormat = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
} as const;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Gradients with per-pixel grain, or the same content blurred into smooth tones. */
function content(width: number, height: number, blur: number) {
  const raw = Buffer.alloc(width * height * 3);
  let seed = 12345;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const grain = (seed >> 16) % 64;
      raw[i] = ((x * 255) / width + grain) & 255;
      raw[i + 1] = ((y * 255) / height + grain / 2) & 255;
      raw[i + 2] = (((x + y) % 256) + grain / 3) & 255;
    }
  const image = sharp(raw, { raw: { width, height, channels: 3 } });
  return blur > 0 ? image.blur(blur) : image;
}

function sourceEncoding(image: sharp.Sharp, format: Stored) {
  if (format === 'jpg') return image.jpeg({ quality: 92 });
  if (format === 'png') return image.png();
  return image.webp({ quality: 90 });
}

async function process(
  name: string,
  sourceFacts: SourceFacts,
  output: RenditionFormat,
  width: number,
  height: number,
  input?: MaterializedRendition
) {
  const job: RenditionProcessingJob = {
    assetId: 'measurement',
    sourceId: name,
    sourceFacts,
    ...(input ? { input } : {}),
    path: output === input?.facts.format ? 'sdr-resize' : 'convert',
    format: output,
    mimeType: mimeByFormat[output],
    width,
    height,
    framing: 'proportional',
    contentWidth: width,
    contentHeight: height,
    motion: 'static',
    range: 'sdr',
    gamut: 'srgb',
    depth: { kind: 'single', bits: 8 },
    alpha: 'opaque',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    maxOutputBytes: initialRenditionLimits.maxOutputBytes,
    readExpiresAt: Date.now() + 600000,
  };
  const started = performance.now();
  const bytes = await runtime.runPromise(
    Effect.gen(function* () {
      const result = yield* (yield* RenditionProcessor).process(job);
      if (result.kind !== 'processed') throw new Error(`${name}: ${result.kind}`);
      return yield* Effect.promise(async () => {
        const chunks: Uint8Array[] = [];
        for await (const chunk of result.bytes) chunks.push(chunk);
        return Buffer.concat(chunks);
      });
    })
  );
  return { bytes, elapsedMs: Math.round(performance.now() - started) };
}

const rgb = (bytes: Buffer) => sharp(bytes).removeAlpha().raw().toBuffer();

/** PSNR in dB (Infinity when identical) and the 99.9th-percentile channel error in levels. */
function compare(a: Buffer, b: Buffer) {
  const histogram = new Uint32Array(256);
  let squared = 0;
  for (let i = 0; i < a.length; i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    squared += difference * difference;
    histogram[Math.abs(difference)] = (histogram[Math.abs(difference)] ?? 0) + 1;
  }
  const mse = squared / a.length;
  let seen = 0;
  let p999 = 0;
  for (let level = 0; level < 256; level++) {
    seen += histogram[level] ?? 0;
    if (seen >= a.length * 0.999) {
      p999 = level;
      break;
    }
  }
  return { psnrDb: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse), p999 };
}

const round = (value: number) => (Number.isFinite(value) ? Math.round(value * 100) / 100 : value);
const outputs: readonly RenditionFormat[] = ['jpg', 'png', 'webp', 'avif', 'gif'];
const storedSizes = [
  [3840, 2160],
  [2560, 1440],
  [1920, 1080],
] as const;
const targetSizes = [
  [3840, 2160],
  [2560, 1440],
  [1920, 1080],
  [1280, 720],
] as const;

async function main() {
  const rows = [];
  for (const [contentName, blur] of [
    ['grainy', 0],
    ['smooth', 4],
  ] as const) {
    const master = await content(5120, 2880, blur).png().toBuffer();
    for (const format of ['jpg', 'png', 'webp'] as const) {
      const source = await sourceEncoding(sharp(master), format).toBuffer();
      const name = `${contentName}-${format}`;
      objects.set(name, source);
      const sourceFacts: SourceFacts = {
        model: `sdr-${format === 'jpg' ? 'jpeg' : format}`,
        mimeType: mimeByFormat[format],
        width: 5120,
        height: 2880,
        byteLength: source.length,
        digest: sha256(source),
        hasAlpha: false,
      };
      for (const [storedWidth, storedHeight] of storedSizes) {
        const storedBytes = await encodeSdrHq1(
          sharp(source).resize(storedWidth, storedHeight, { fit: 'fill' }),
          format
        ).toBuffer();
        const materializedId = sha256(Buffer.from(`${name}-${storedWidth}`));
        objects.set(materializedId, storedBytes);
        const stored: MaterializedRendition = {
          materializedId,
          sourceId: name,
          sourceDigest: sourceFacts.digest,
          profileRevision: 'sdr-hq-1',
          provenance: {
            path: 'sdr-resize',
            sdrPrecedence: 'authored-sdr',
            privacy: 'generated-output-1',
          },
          facts: {
            width: storedWidth,
            height: storedHeight,
            format,
            mimeType: mimeByFormat[format],
            byteLength: storedBytes.length,
            digest: sha256(storedBytes),
            motion: 'static',
            range: 'sdr',
            gamut: 'srgb',
            depth: { kind: 'single', bits: 8 },
            alpha: 'opaque',
            orientation: 1,
          },
        };
        for (const [width, height] of targetSizes) {
          if (width > storedWidth) continue;
          const reference = await sharp(source)
            .resize(width, height, { fit: 'fill' })
            .raw()
            .toBuffer();
          for (const output of outputs) {
            const direct = await process(name, sourceFacts, output, width, height);
            const reused = await process(name, sourceFacts, output, width, height, stored);
            const directError = compare(await rgb(direct.bytes), reference);
            const reusedError = compare(await rgb(reused.bytes), reference);
            rows.push({
              content: contentName,
              stored: `${storedWidth}x${storedHeight} ${format}`,
              target: `${width}x${height} ${output}`,
              input: format,
              output,
              geometry: width === storedWidth ? 'same-size' : 'downscale',
              directPsnrDb: round(directError.psnrDb),
              reusedPsnrDb: round(reusedError.psnrDb),
              directP999: directError.p999,
              reusedP999: reusedError.p999,
              directMs: direct.elapsedMs,
              reusedMs: reused.elapsedMs,
            });
          }
        }
      }
    }
  }
  const evidence = new Map<string, Record<string, number | string>>();
  for (const row of rows) {
    const key = `${row.input}/${row.output}/${row.geometry}`;
    const loss = Number.isFinite(row.directPsnrDb)
      ? row.directPsnrDb - row.reusedPsnrDb
      : Number.isFinite(row.reusedPsnrDb)
        ? Infinity
        : 0;
    const prior = evidence.get(key);
    evidence.set(key, {
      input: row.input,
      output: row.output,
      geometry: row.geometry,
      psnrLossDb: round(Math.max(Number(prior?.psnrLossDb ?? -Infinity), loss)),
      p999IncreaseLevels: Math.max(
        Number(prior?.p999IncreaseLevels ?? -Infinity),
        row.reusedP999 - row.directP999
      ),
      minPsnrDb: round(Math.min(Number(prior?.minPsnrDb ?? Infinity), row.reusedPsnrDb)),
      maxP999Levels: Math.max(Number(prior?.maxP999Levels ?? 0), row.reusedP999),
    });
  }
  console.log(
    JSON.stringify(
      {
        host: {
          cpu: cpus()[0]?.model,
          parallelism: availableParallelism(),
          memoryMiB: Math.round(totalmem() / 1048576),
          node: globalThis.process.version,
          sharp: sharp.versions,
        },
        evidence: [...evidence.values()],
        rows,
      },
      (_key, value) => (value === Infinity ? 'Infinity' : value),
      2
    )
  );
}

try {
  await main();
} finally {
  await runtime.dispose();
}
