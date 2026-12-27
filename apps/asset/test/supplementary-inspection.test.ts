import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Deferred, Effect, Exit, Fiber, Layer, Logger, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { supplementaryInspectorLayer } from '../src/adapters/inspection/index.js';
import { NativeWork, nativeWorkLayer } from '../src/adapters/native/index.js';
import {
  type InspectionWork,
  SupplementaryInspector,
} from '../src/capabilities/inspection/index.js';
import {
  SourceBytes,
  type SourceBytesPort,
  type SourceFacts,
  SourceFailure,
} from '../src/capabilities/sources/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const stored = new Map<string, Buffer>();
const closed: string[] = [];
const bytes: SourceBytesPort = {
  put: () => Effect.die('unused'),
  readCandidate: () => Effect.die('unused'),
  prepare: () => Effect.die('unused'),
  read: (sourceId) =>
    Effect.suspend(() => {
      const body = stored.get(sourceId);
      if (!body) return Effect.fail(new SourceFailure({ operation: 'read', cause: null }));
      return Effect.succeed({
        bytes: (async function* () {
          yield body;
        })(),
        close: () =>
          Effect.sync(() => {
            closed.push(sourceId);
          }),
        closed: Effect.void,
      });
    }),
};
function runtime(timeoutMs = 60000, source: SourceBytesPort = bytes) {
  const native = nativeWorkLayer();
  return ManagedRuntime.make(
    Layer.merge(
      supplementaryInspectorLayer({ timeoutMs }).pipe(
        Layer.provide(Layer.merge(native, Layer.succeed(SourceBytes, source)))
      ),
      native
    )
  );
}
async function work(
  sourceId: string,
  body: Buffer,
  mimeType: string,
  overrides: Partial<SourceFacts> = {}
): Promise<InspectionWork> {
  stored.set(sourceId, body);
  const {
    width = 1,
    height = 1,
    pages = 1,
  } = await sharp(body, { animated: true })
    .metadata()
    .catch(() => ({ width: 1, height: 1, pages: 1 }));
  return {
    id: sourceId,
    assetId: 'asset_native',
    sourceId,
    leaseId: 'lease',
    attempts: 1,
    facts: {
      model: 'fixture',
      mimeType,
      width,
      height: height / pages,
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
      ...(pages > 1 ? { animation: { frames: pages, loop: 0, delaysMs: [] } } : {}),
      ...overrides,
    },
  };
}
const inspect = (r: ReturnType<typeof runtime>, item: InspectionWork) =>
  r.runPromise(
    Effect.gen(function* () {
      return yield* (yield* SupplementaryInspector).inspect(item);
    })
  );
function rgba(width: number, height: number, alpha: (index: number) => number) {
  const raw = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    raw[index * 4] = 200;
    raw[index * 4 + 1] = 100;
    raw[index * 4 + 2] = 50;
    raw[index * 4 + 3] = alpha(index);
  }
  return sharp(raw, { raw: { width, height, channels: 4 } });
}
function workerChildren() {
  try {
    return execFileSync('ps', ['-o', 'pid=,args=', '--ppid', String(process.pid)], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => line.includes('supplementary-worker'))
      .map((line) => Number(line.trim().split(/\s+/)[0]));
  } catch {
    return [];
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('native supplementary inspection', drivenAdapterIntegrationTests, () => {
  it('reports actual range, primaries, coded depth and alpha of real encodings', async () => {
    const r = runtime();
    try {
      const jpeg = await sharp({
        create: { width: 64, height: 48, channels: 3, background: '#808080' },
      })
        .jpeg()
        .toBuffer();
      expect(await inspect(r, await work('jpeg', jpeg, 'image/jpeg'))).toEqual({
        kind: 'inspected',
        facts: { range: 'sdr', gamut: 'srgb', depth: { kind: 'single', bits: 8 }, alpha: 'opaque' },
      });
      const p3 = await rgba(32, 32, (index) => index % 256)
        .toColourspace('rgb16')
        .withIccProfile('p3')
        .png()
        .toBuffer();
      expect(await inspect(r, await work('p3-png', p3, 'image/png'))).toEqual({
        kind: 'inspected',
        facts: {
          range: 'sdr',
          gamut: 'p3',
          depth: { kind: 'single', bits: 16 },
          alpha: 'fractional',
        },
      });
      const binary = await rgba(32, 32, (index) => (index % 2 ? 255 : 0))
        .webp({ lossless: true })
        .toBuffer();
      expect(await inspect(r, await work('binary-webp', binary, 'image/webp'))).toMatchObject({
        facts: { alpha: 'binary', depth: { kind: 'single', bits: 8 } },
      });
      for (const [name, alpha, expected] of [
        ['opaque16', () => 255, 'opaque'],
        ['binary16', (index: number) => (index % 2 ? 255 : 0), 'binary'],
      ] as const) {
        const wide = await rgba(16, 16, alpha).toColourspace('rgb16').png().toBuffer();
        expect(await inspect(r, await work(name, wide, 'image/png'))).toMatchObject({
          facts: { alpha: expected, depth: { kind: 'single', bits: 16 } },
        });
      }
      const opaqueAlpha = await rgba(16, 16, () => 255)
        .png()
        .toBuffer();
      expect(await inspect(r, await work('opaque-png', opaqueAlpha, 'image/png'))).toMatchObject({
        facts: { alpha: 'opaque' },
      });
      const cmyk = await sharp({
        create: { width: 16, height: 16, channels: 3, background: '#336699' },
      })
        .toColourspace('cmyk')
        .jpeg()
        .toBuffer();
      expect(await inspect(r, await work('cmyk', cmyk, 'image/jpeg'))).toMatchObject({
        facts: { gamut: null },
      });
    } finally {
      await r.dispose();
    }
  });

  it('scans alpha across every animated frame', async () => {
    const r = runtime();
    try {
      // The first frame is opaque; only the later frame introduces fractional alpha.
      const animated = await animatedWithAlpha([1, 0.3]);
      expect(await inspect(r, await work('animated', animated, 'image/webp'))).toMatchObject({
        facts: { alpha: 'fractional' },
      });
    } finally {
      await r.dispose();
    }
  });

  it.each([
    // Three files carry a Display P3 profile; the Ultra HDR file has none.
    ['android-iso', 'p3'],
    ['android-xmp', 'srgb'],
    ['apple-new', 'p3'],
    ['apple-old', 'p3'],
  ] as const)('reports the %s gain-map JPEG as HDR in its base gamut %s', async (name, gamut) => {
    const r = runtime();
    try {
      const file = readFileSync(`./test/fixtures/gain-map/gainmap-${name}.jpg`);
      expect(await inspect(r, await work(name, file, 'image/jpeg'))).toMatchObject({
        facts: {
          range: 'hdr',
          gamut,
          depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 },
          alpha: 'opaque',
        },
      });
    } finally {
      await r.dispose();
    }
  });

  it('keeps HDR and gain-map signalled characteristics unknown', async () => {
    const r = runtime();
    try {
      const pngWithCicp = (base: Buffer, cicp: readonly [number, number, number, number]) => {
        const body = Buffer.from(cicp);
        const chunk = Buffer.concat([Buffer.from([0, 0, 0, 4]), Buffer.from('cICP'), body]);
        const crc = Buffer.alloc(4);
        crc.writeInt32BE(zlibCrc(Buffer.concat([Buffer.from('cICP'), body])));
        return Buffer.concat([base.subarray(0, 33), chunk, crc, base.subarray(33)]);
      };
      const png = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#000000' },
      })
        .png()
        .toBuffer();
      const pq = pngWithCicp(png, [9, 16, 0, 1]);
      expect(await inspect(r, await work('pq-png', pq, 'image/png'))).toMatchObject({
        facts: { range: null, gamut: 'rec2020', depth: { kind: 'single', bits: 8 } },
      });
      // PNG cICP primaries take precedence over embedded iCCP and never fall back when unknown.
      const p3IccPng = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#000000' },
      })
        .withIccProfile('p3')
        .png()
        .toBuffer();
      expect(
        await inspect(
          r,
          await work('cicp-overrides-iccp', pngWithCicp(p3IccPng, [9, 16, 0, 1]), 'image/png')
        )
      ).toMatchObject({
        facts: { range: null, gamut: 'rec2020', depth: { kind: 'single', bits: 8 } },
      });
      expect(
        await inspect(
          r,
          await work('cicp-unknown-no-fallback', pngWithCicp(p3IccPng, [2, 13, 0, 1]), 'image/png')
        )
      ).toMatchObject({
        facts: { range: 'sdr', gamut: null, depth: { kind: 'single', bits: 8 } },
      });
      const jpeg = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#000000' },
      })
        .jpeg()
        .toBuffer();
      const mpf = Buffer.from('MPF\0II*\0');
      const segment = Buffer.concat([Buffer.from([0xff, 0xe2, 0, mpf.length + 2]), mpf]);
      const gainMap = Buffer.concat([jpeg.subarray(0, 2), segment, jpeg.subarray(2)]);
      expect(await inspect(r, await work('gain-map', gainMap, 'image/jpeg'))).toMatchObject({
        facts: { range: null, depth: null },
      });
    } finally {
      await r.dispose();
    }
  });

  it('separates terminal unreadable Sources from technical failures', async () => {
    const r = runtime();
    try {
      const unreadable = Buffer.from('this is not an encoded image');
      expect(await inspect(r, await work('unreadable', unreadable, 'image/png'))).toEqual({
        kind: 'uninspectable',
      });
      expect(await inspect(r, await work('unsupported-format', unreadable, 'image/gif'))).toEqual({
        kind: 'uninspectable',
      });
      const jpeg = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#000000' },
      })
        .jpeg()
        .toBuffer();
      const changed = await work('changed', jpeg, 'image/jpeg', { digest: 'f'.repeat(64) });
      const failure = await r.runPromise(
        Effect.gen(function* () {
          return yield* (yield* SupplementaryInspector).inspect(changed);
        }).pipe(Effect.flip)
      );
      // The failure keeps why the child did not finish.
      expect(failure.operation).toBe('inspect-supplementary');
      expect(failure.cause).toMatchObject({
        cause: { code: 2, aborted: false, oversize: false },
      });
      const missing = await r.runPromiseExit(
        Effect.gen(function* () {
          return yield* (yield* SupplementaryInspector).inspect({
            ...changed,
            sourceId: 'missing',
          });
        })
      );
      expect(Exit.isFailure(missing)).toBe(true);
      expect(closed).toContain('changed');
    } finally {
      await r.dispose();
    }
  });

  // Defect verification for telemetry: failures were once logged as an Error field, which
  // the production JSON formatter writes as {}. This proves the logging mechanism keeps the
  // error chain; it is not a general assertion on individual log lines.
  it('keeps why supplementary inspection failed in production-formatted logs', async () => {
    const r = runtime();
    try {
      const jpeg = await sharp({
        create: { width: 8, height: 8, channels: 3, background: '#000000' },
      })
        .jpeg()
        .toBuffer();
      const changed = await work('logged', jpeg, 'image/jpeg', { digest: 'f'.repeat(64) });
      const logged: string[] = [];
      const json = Logger.layer([Logger.map(Logger.formatJson, (line) => logged.push(line))]);
      await r.runPromiseExit(
        Effect.gen(function* () {
          return yield* (yield* SupplementaryInspector).inspect(changed);
        }).pipe(Effect.provide(json))
      );
      const causes = logged.map((line) => JSON.parse(line).cause);
      expect(causes).toEqual([expect.stringContaining('"code":2')]);
    } finally {
      await r.dispose();
    }
  });

  it('inspects within a held reservation without waiting for a second background slot', async () => {
    const item = await work(
      'reserved',
      await rgba(2, 2, () => 255)
        .png()
        .toBuffer(),
      'image/png'
    );
    const r = runtime();
    try {
      const outcome = await r.runPromise(
        Effect.gen(function* () {
          const inspector = yield* SupplementaryInspector;
          const native = yield* NativeWork;
          return yield* inspector.reserve(
            Effect.gen(function* () {
              // The reservation holds the only background slot.
              const blocked = yield* native.run('background', Effect.void).pipe(Effect.forkChild);
              const outcome = yield* inspector.inspect(item);
              expect(blocked.pollUnsafe()).toBeUndefined();
              yield* Fiber.interrupt(blocked);
              return outcome;
            })
          );
        }).pipe(Effect.timeout('20 seconds'))
      );
      expect(outcome).toMatchObject({ kind: 'inspected', facts: { alpha: 'opaque' } });
    } finally {
      await r.dispose();
    }
  });

  it('spends one per-file deadline across reading the Source and inspecting it', async () => {
    const small = await rgba(2, 2, () => 255)
      .png()
      .toBuffer();
    const item = await work('slow-read', small, 'image/png');
    const timeoutMs = 1500;
    // Reading alone outlasts the deadline; the child alone would finish well within it.
    const slow = runtime(timeoutMs, {
      ...bytes,
      read: (sourceId, assetId, lifetimeMs) =>
        bytes.read(sourceId, assetId, lifetimeMs).pipe(Effect.delay(timeoutMs + 300)),
    });
    try {
      const failure = await slow.runPromise(
        Effect.gen(function* () {
          return yield* (yield* SupplementaryInspector).inspect(item);
        }).pipe(Effect.flip)
      );
      expect(failure.operation).toBe('inspect-supplementary');
      expect(workerChildren()).toEqual([]);
    } finally {
      await slow.dispose();
    }
  });

  it('kills the child and releases its native slot on interruption and deadline expiry', async () => {
    const large = await rgba(4000, 4000, (index) => index % 256)
      .png({ compressionLevel: 0 })
      .toBuffer();
    const item = await work('large', large, 'image/png');
    const r = runtime();
    try {
      await r.runPromise(
        Effect.gen(function* () {
          const inspector = yield* SupplementaryInspector;
          const fiber = yield* inspector.inspect(item).pipe(Effect.forkDetach);
          let children: number[] = [];
          for (let attempt = 0; attempt < 500 && children.length === 0; attempt++) {
            yield* Effect.sleep('10 millis');
            children = workerChildren();
          }
          expect(children).toHaveLength(1);
          yield* Fiber.interrupt(fiber);
          for (const pid of children) expect(alive(pid)).toBe(false);
          // Both slots are free again: two foreground files start immediately.
          const native = yield* NativeWork;
          const started = yield* Deferred.make<void>();
          let running = 0;
          const hold = native.run(
            'foreground',
            Effect.sync(() => {
              running++;
            }).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  running === 2 ? Deferred.succeed(started, undefined) : Effect.void
                )
              ),
              Effect.andThen(Deferred.await(started))
            )
          );
          yield* Effect.all([hold, hold], { concurrency: 2 }).pipe(Effect.timeout('2 seconds'));
        })
      );
    } finally {
      await r.dispose();
    }
    const hurried = runtime(1);
    try {
      const exit = await hurried.runPromiseExit(
        Effect.gen(function* () {
          return yield* (yield* SupplementaryInspector).inspect(item);
        })
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(workerChildren()).toEqual([]);
    } finally {
      await hurried.dispose();
    }
  });
});

function zlibCrc(data: Buffer) {
  let crc = -1;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return crc ^ -1;
}

/** Independently encoded 1x1 lossless frames, as in the picture animation fixture. */
async function animatedWithAlpha(alphas: readonly number[]) {
  const chunk = (tag: string, body: Buffer) => {
    const bytes = Buffer.alloc(8 + body.length + (body.length % 2));
    bytes.write(tag);
    bytes.writeUInt32LE(body.length, 4);
    body.copy(bytes, 8);
    return bytes;
  };
  const frames = await Promise.all(
    alphas.map((alpha) =>
      sharp({
        create: { width: 1, height: 1, channels: 4, background: { r: 18, g: 52, b: 86, alpha } },
      })
        .webp({ lossless: true })
        .toBuffer()
    )
  );
  const extended = Buffer.alloc(10);
  extended[0] = 0x12; // animation and alpha
  const header = Buffer.alloc(16);
  header.writeUIntLE(10, 12, 3);
  const animation = Buffer.alloc(6);
  const payload = Buffer.concat([
    Buffer.from('WEBP'),
    chunk('VP8X', extended),
    chunk('ANIM', animation),
    ...frames.map((frame) => chunk('ANMF', Buffer.concat([header, frame.subarray(12)]))),
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF');
  riff.writeUInt32LE(payload.length, 4);
  return Buffer.concat([riff, payload]);
}
