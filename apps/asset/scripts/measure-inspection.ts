/**
 * Repeatable measurement of the implemented supplementary Inspection path.
 *
 * Generates maximum-profile admitted Sources, runs each through the production
 * inspector (isolated child, background native lane) and reports wall time and the
 * child's peak resident memory. Run with `make run PACKAGE=asset SCRIPT=measure:inspection`.
 */
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { availableParallelism, cpus, totalmem } from 'node:os';
import { Effect, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { supplementaryInspectorLayer } from '../src/adapters/inspection/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { SupplementaryInspector } from '../src/capabilities/inspection/index.js';
import { SourceBytes, type SourceFacts } from '../src/capabilities/sources/index.js';

const fixtures: Map<string, Buffer> = new Map();
const runtime = ManagedRuntime.make(
  supplementaryInspectorLayer({ timeoutMs: 600000 }).pipe(
    Layer.provide(
      Layer.merge(
        nativeWorkLayer(),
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

async function measure(name: string, body: Buffer, mimeType: string, frames = 1) {
  const metadata = await sharp(body, { animated: true, limitInputPixels: false }).metadata();
  fixtures.set(name, body);
  const facts: SourceFacts = {
    model: 'measurement',
    mimeType,
    width: metadata.width ?? 1,
    height: metadata.pageHeight ?? metadata.height ?? 1,
    byteLength: body.length,
    digest: createHash('sha256').update(body).digest('hex'),
    ...(frames > 1 ? { animation: { frames, loop: 0, delaysMs: [] } } : {}),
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
      return yield* (yield* SupplementaryInspector).inspect({
        id: name,
        assetId: 'measurement',
        sourceId: name,
        leaseId: 'measurement',
        attempts: 1,
        facts,
      });
    })
  );
  const elapsedMs = Math.round(performance.now() - started);
  sampling = false;
  await sampler;
  return {
    name,
    pixels: facts.width * facts.height * frames,
    encodedBytes: body.length,
    elapsedMs,
    childPeakRssMiB: Math.round(peak / 1024),
    outcome,
  };
}

/** Alpha that is everywhere opaque forces the complete scan, the worst case. */
const opaqueAlpha = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 4, background: { r: 30, g: 60, b: 90, alpha: 1 } } });

/** Assembles independently encoded full-canvas frames into one animated WebP. */
async function animation(size: number, frames: number) {
  const chunk = (tag: string, body: Buffer) => {
    const bytes = Buffer.alloc(8 + body.length + (body.length % 2));
    bytes.write(tag);
    bytes.writeUInt32LE(body.length, 4);
    body.copy(bytes, 8);
    return bytes;
  };
  const frame = (await opaqueAlpha(size, size).webp({ lossless: true }).toBuffer()).subarray(12);
  const extended = Buffer.alloc(10);
  extended[0] = 0x12;
  extended.writeUIntLE(size - 1, 4, 3);
  extended.writeUIntLE(size - 1, 7, 3);
  const header = Buffer.alloc(16);
  header.writeUIntLE(size - 1, 6, 3);
  header.writeUIntLE(size - 1, 9, 3);
  header.writeUIntLE(40, 12, 3);
  const payload = Buffer.concat([
    Buffer.from('WEBP'),
    chunk('VP8X', extended),
    chunk('ANIM', Buffer.alloc(6)),
    ...Array.from({ length: frames }, () => chunk('ANMF', Buffer.concat([header, frame]))),
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF');
  riff.writeUInt32LE(payload.length, 4);
  return Buffer.concat([riff, payload]);
}

async function main() {
  const results = [];
  results.push(
    await measure(
      'jpeg-20000x5000',
      await sharp({ create: { width: 20000, height: 5000, channels: 3, background: '#405060' } })
        .jpeg()
        .toBuffer(),
      'image/jpeg'
    )
  );
  results.push(
    await measure(
      'png-rgba8-10000x10000',
      await opaqueAlpha(10000, 10000).png().toBuffer(),
      'image/png'
    )
  );
  results.push(
    await measure(
      'png-rgba16-10000x10000',
      await opaqueAlpha(10000, 10000).toColourspace('rgb16').png().toBuffer(),
      'image/png'
    )
  );
  results.push(
    await measure(
      'webp-rgba-16383x6103',
      await opaqueAlpha(16383, 6103).webp({ lossless: true }).toBuffer(),
      'image/webp'
    )
  );
  for (const frames of [100, 1000]) {
    const animated = await animation(512, frames);
    results.push(await measure(`webp-animated-512x512x${frames}`, animated, 'image/webp', frames));
  }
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
