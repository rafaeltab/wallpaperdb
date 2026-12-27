/**
 * Repeatable measurement of the implemented proportional SDR rendition resize, qualified
 * static SDR format conversion and animation paths.
 *
 * Generates maximum-profile admitted Sources, runs each through the production
 * rendition processor (isolated child, foreground native lane, bounded transient staging)
 * and reports wall time, child peak resident memory, and encoded output size.
 * Run with `make run PACKAGE=asset SCRIPT=measure:renditions`; `ARGS=animation` measures only
 * the animation profiles.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { availableParallelism, cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { createWebpAnimationWriter } from '../src/adapters/image/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../src/adapters/sources/index.js';
import {
  initialRenditionLimits,
  MaterializedBytes,
  type RenditionProcessingJob,
  RenditionProcessor,
  SourceBytes,
  type SourceFacts,
} from '../src/capabilities/sources/index.js';

const fixtures: Map<string, Buffer> = new Map();
const runtime = ManagedRuntime.make(
  renditionProcessorLayer({ timeoutMs: 600000 }).pipe(
    Layer.provide(
      Layer.mergeAll(
        nativeWorkLayer(),
        Layer.succeed(MaterializedBytes, {
          put: () => Effect.die('unused'),
          reclaim: () => Effect.die('unused'),
          read: () => Effect.die('unused'),
        }),
        Layer.succeed(SourceBytes, {
          put: () => Effect.die('unused'),
          readCandidate: () => Effect.die('unused'),
          prepare: () => Effect.die('unused'),
          read: (sourceId) =>
            Effect.sync(() => {
              const body = fixtures.get(sourceId);
              if (!body) throw new Error('Missing fixture');
              return {
                bytes: (async function* () {
                  yield body;
                })(),
                close: () => Effect.void,
                closed: Effect.void,
              };
            }),
        })
      )
    )
  )
);

async function workerChildren() {
  const threads = await readdir(`/proc/${process.pid}/task`);
  const groups = await Promise.all(
    threads.map((thread) =>
      readFile(`/proc/${process.pid}/task/${thread}/children`, 'utf8').catch(() => '')
    )
  );
  return groups.flatMap((group) => group.trim().split(/\s+/).filter(Boolean).map(Number));
}
async function peakKiB(pid: number) {
  const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
  return Number(/VmHWM:\s+(\d+)/.exec(status)?.[1] ?? 0);
}

const mimeByFormat = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
} as const;

async function measure(
  name: string,
  body: Buffer,
  format: 'jpg' | 'png' | 'webp',
  targetWidth: number,
  targetHeight: number,
  depthBits: 8 | 16 = 8,
  output: keyof typeof mimeByFormat = format,
  overrides: Partial<RenditionProcessingJob> = {}
) {
  const metadata = await sharp(body, { limitInputPixels: false }).metadata();
  const timing = await sharp(body, { limitInputPixels: false, animated: true }).metadata();
  const frames = timing.pages ?? 1;
  fixtures.set(name, body);
  const sourceFacts: SourceFacts = {
    model: `${frames > 1 ? 'animated-' : ''}sdr-${format === 'jpg' ? 'jpeg' : format}`,
    ...(frames > 1
      ? { animation: { frames, loop: timing.loop ?? 0, delaysMs: timing.delay ?? [] } }
      : {}),
    mimeType: mimeByFormat[format],
    width: metadata.width ?? 1,
    height: metadata.height ?? 1,
    byteLength: body.length,
    digest: createHash('sha256').update(body).digest('hex'),
    hasAlpha: metadata.hasAlpha ?? false,
    orientation: metadata.orientation ?? 1,
  };
  let peak = 0;
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      for (const pid of await workerChildren()) peak = Math.max(peak, await peakKiB(pid));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  })();
  const started = performance.now();
  const outcome = await runtime.runPromise(
    Effect.gen(function* () {
      const result = yield* (yield* RenditionProcessor).process({
        assetId: 'measurement',
        sourceId: name,
        sourceFacts,
        path: output === format ? 'sdr-resize' : 'convert',
        format: output,
        mimeType: mimeByFormat[output],
        width: targetWidth,
        height: targetHeight,
        framing: 'proportional',
        contentWidth: targetWidth,
        contentHeight: targetHeight,
        motion: 'static',
        range: 'sdr',
        gamut: 'srgb',
        gamutOperation: 'keep',
        alphaOperation: { kind: output === 'gif' && sourceFacts.hasAlpha ? 'threshold' : 'keep' },
        depth: { kind: 'single', bits: depthBits },
        alpha: sourceFacts.hasAlpha ? (output === 'gif' ? 'binary' : 'fractional') : 'opaque',
        maxOutputBytes: initialRenditionLimits.maxOutputBytes,
        readExpiresAt: Date.now() + 600000,
        ...overrides,
      });
      if (result.kind === 'processed') {
        yield* result.close();
        return { kind: 'processed' as const, facts: result.facts };
      }
      return result;
    })
  );
  const elapsedMs = Math.round(performance.now() - started);
  sampling = false;
  await sampler;
  return {
    name,
    input: `${sourceFacts.width}x${sourceFacts.height}${frames > 1 ? `x${frames}` : ''}`,
    output: `${targetWidth}x${targetHeight}`,
    inputBytes: body.length,
    outputBytes: outcome.kind === 'processed' ? outcome.facts.byteLength : null,
    kind: outcome.kind,
    elapsedMs,
    childPeakRssMiB: Math.round(peak / 1024),
  };
}

function noisyRgb(width: number, height: number) {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  return sharp(raw, { raw: { width, height, channels: 3 } });
}

/** An animated WebP of full-canvas lossless frames, each 100 ms. */
async function animation(
  width: number,
  height: number,
  frames: (index: number) => sharp.Sharp,
  count: number
) {
  const dir = await mkdtemp(join(tmpdir(), 'measure-animation-'));
  try {
    const path = join(dir, 'animation.webp');
    const writer = await createWebpAnimationWriter(path, { width, height, loop: 0 });
    try {
      for (let index = 0; index < count; index++)
        await writer.add(await frames(index).webp({ lossless: true, effort: 0 }).toBuffer(), 100);
    } finally {
      await writer.close();
    }
    return await readFile(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const solid = (size: number) => (index: number) =>
  sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: index % 2 ? '#123456' : '#fedcba',
    },
  });

const opaqueAlpha = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 4, background: { r: 30, g: 60, b: 90, alpha: 1 } } });

const animationOnly = process.argv[2] === 'animation';

async function main() {
  const results = [];
  if (!animationOnly) results.push(...(await stills()));
  results.push(...(await animations()));
  report(results);
}

async function stills() {
  const results = [];
  const jpeg100mp = await sharp({
    create: { width: 20000, height: 5000, channels: 3, background: '#405060' },
  })
    .jpeg()
    .toBuffer();
  results.push(await measure('jpeg-20000x5000-to-1920x480', jpeg100mp, 'jpg', 1920, 480));
  results.push(await measure('jpeg-20000x5000-to-7680x1920', jpeg100mp, 'jpg', 7680, 1920));
  results.push(await measure('jpeg-20000x5000-to-19996x4999', jpeg100mp, 'jpg', 19996, 4999));

  const jpeg16x9 = await sharp({
    create: { width: 13332, height: 7499, channels: 3, background: '#405060' },
  })
    .jpeg()
    .toBuffer();
  results.push(await measure('jpeg-13332x7499-to-7680x4320', jpeg16x9, 'jpg', 7680, 4320));

  const png8 = await opaqueAlpha(10000, 10000).png().toBuffer();
  results.push(await measure('png8-10000x10000-to-3840x3840', png8, 'png', 3840, 3840));
  results.push(await measure('png8-10000x10000-to-5760x5760', png8, 'png', 5760, 5760));

  const png16 = await opaqueAlpha(10000, 10000).toColourspace('rgb16').png().toBuffer();
  results.push(await measure('png16-10000x10000-to-3840x3840', png16, 'png', 3840, 3840, 16));
  results.push(await measure('png16-10000x10000-to-5760x5760', png16, 'png', 5760, 5760, 16));

  const webp100mp = await opaqueAlpha(16383, 6103).webp({ lossless: true }).toBuffer();
  results.push(await measure('webp-16383x6103-to-3840x1431', webp100mp, 'webp', 3840, 1431));
  results.push(await measure('webp-16383x6103-to-7680x2861', webp100mp, 'webp', 7680, 2861));

  const noisyPng = await noisyRgb(5000, 5000).png({ compressionLevel: 6 }).toBuffer();
  results.push(await measure('png8-noisy-5000x5000-to-3840x3840', noisyPng, 'png', 3840, 3840));
  results.push(await measure('png8-noisy-5000x5000-to-4800x4800', noisyPng, 'png', 4800, 4800));

  const noisyJpeg = await noisyRgb(7680, 4320).jpeg({ quality: 92, progressive: true }).toBuffer();
  results.push(await measure('jpeg-noisy-7680x4320-to-7200x4050', noisyJpeg, 'jpg', 7200, 4050));

  const photo = await noisyRgb(7680, 4320).jpeg({ quality: 92 }).toBuffer();
  for (const output of ['avif', 'webp', 'png', 'gif'] as const)
    results.push(
      await measure(
        `jpeg-noisy-7680x4320-to-${output}-7680x4320`,
        photo,
        'jpg',
        7680,
        4320,
        8,
        output
      )
    );
  results.push(
    await measure('jpeg-noisy-7680x4320-to-gif-3840x2160', photo, 'jpg', 3840, 2160, 8, 'gif')
  );
  // Blurred noise has many smooth unique colors: the worst case found for GIF quantization.
  const smooth = await noisyRgb(7680, 4320).blur(8).png().toBuffer();
  for (const output of ['avif', 'webp', 'gif'] as const)
    results.push(
      await measure(
        `png8-smooth-7680x4320-to-${output}-7680x4320`,
        smooth,
        'png',
        7680,
        4320,
        8,
        output
      )
    );
  results.push(
    await measure('png8-smooth-7680x4320-to-gif-3840x2160', smooth, 'png', 3840, 2160, 8, 'gif')
  );
  // The same content through JPEG was the slowest and largest AVIF encode found.
  const smoothJpeg = await noisyRgb(7680, 4320).blur(8).jpeg({ quality: 92 }).toBuffer();
  results.push(
    await measure(
      'jpeg-smooth-7680x4320-to-avif-7680x4320',
      smoothJpeg,
      'jpg',
      7680,
      4320,
      8,
      'avif'
    )
  );
  // Alpha drop before resizing stages a full-resolution PNG; compositing 16-bit samples runs
  // in raw memory; gamut conversion runs through the ICC transform.
  const translucent100mp = await sharp({
    create: {
      width: 10000,
      height: 10000,
      channels: 4,
      background: { r: 30, g: 60, b: 90, alpha: 0.5 },
    },
  })
    .toColourspace('rgb16')
    .png()
    .toBuffer();
  const opaqueOutput = { alpha: 'opaque', path: 'convert' } as const;
  results.push(
    await measure(
      'png16-alpha-10000x10000-drop-to-jpg-5760x5760',
      translucent100mp,
      'png',
      5760,
      5760,
      8,
      'jpg',
      {
        ...opaqueOutput,
        alphaOperation: { kind: 'drop' },
      }
    )
  );
  results.push(
    await measure(
      'png16-alpha-10000x10000-composite-to-png16-5760x5760',
      translucent100mp,
      'png',
      5760,
      5760,
      16,
      'png',
      {
        ...opaqueOutput,
        alphaOperation: { kind: 'composite', color: '#ff8800' },
      }
    )
  );
  const p3Photo = await noisyRgb(13332, 7499).withIccProfile('p3').jpeg({ quality: 92 }).toBuffer();
  results.push(
    await measure(
      'jpeg-p3-13332x7499-to-srgb-webp-7680x4320',
      p3Photo,
      'jpg',
      7680,
      4320,
      8,
      'webp',
      {
        path: 'convert',
        gamutOperation: 'convert',
      }
    )
  );
  const translucent = await sharp({
    create: {
      width: 3840,
      height: 2160,
      channels: 4,
      background: { r: 30, g: 60, b: 90, alpha: 0.5 },
    },
  })
    .png()
    .toBuffer();
  results.push(
    await measure(
      'png8-translucent-3840x2160-to-gif-3840x2160',
      translucent,
      'png',
      3840,
      2160,
      8,
      'gif'
    )
  );

  return results;
}

async function animations() {
  const results = [];
  // Animated pictures at the animation limits (190 512-square frames, 10,000 frames): noisy
  // frames cost the most per frame; solid frames encode to a few dozen bytes, so the 5 MiB
  // picture admission allows far more of them than the limits, as the 2,000-frame profile shows.
  const animated = { motion: 'animated', path: 'convert', alpha: 'opaque' } as const;
  const resized = { ...animated, path: 'sdr-resize' } as const;
  const p3 = { ...animated, gamut: 'p3', gamutOperation: 'convert' } as const;
  for (const count of [40, 190]) {
    const noisy = await animation(
      512,
      512,
      (index) =>
        noisyRgb(512, 512)
          .modulate({ hue: index * 9 })
          .ensureAlpha(),
      count
    );
    const name = `webp-noisy-512x512x${count}`;
    results.push(await measure(`${name}-to-webp-256`, noisy, 'webp', 256, 256, 8, 'webp', resized));
    results.push(await measure(`${name}-to-gif-512`, noisy, 'webp', 512, 512, 8, 'gif', animated));
    results.push(await measure(`${name}-to-p3-webp-512`, noisy, 'webp', 512, 512, 8, 'webp', p3));
  }
  for (const count of [190, 2000]) {
    const many = await animation(512, 512, solid(512), count);
    const name = `webp-solid-512x512x${count}`;
    results.push(await measure(`${name}-to-webp-256`, many, 'webp', 256, 256, 8, 'webp', resized));
    results.push(await measure(`${name}-to-gif-512`, many, 'webp', 512, 512, 8, 'gif', animated));
  }
  const tiny = await animation(16, 16, solid(16), 10000);
  const name = 'webp-solid-16x16x10000';
  results.push(await measure(`${name}-to-gif-16`, tiny, 'webp', 16, 16, 8, 'gif', animated));
  results.push(await measure(`${name}-to-webp-16`, tiny, 'webp', 16, 16, 8, 'webp', animated));
  return results;
}

function report(results: readonly unknown[]) {
  console.log(
    JSON.stringify(
      {
        host: {
          cpu: cpus()[0]?.model,
          parallelism: availableParallelism(),
          memoryMiB: Math.round(totalmem() / 1048576),
          node: process.version,
          sharp: sharp.versions,
        },
        results,
      },
      null,
      2
    )
  );
}

try {
  await main();
} finally {
  await runtime.dispose();
}
