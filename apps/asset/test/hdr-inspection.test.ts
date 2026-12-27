import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { supplementaryInspectorLayer } from '../src/adapters/inspection/index.js';
import { nativeWorkLayer } from '../src/adapters/native/index.js';
import { SupplementaryInspector } from '../src/capabilities/inspection/index.js';
import {
  initialSourcePolicies,
  MandatoryInspection,
  SourceBytes,
  type SourceBytesPort,
  type SourceFacts,
  type SourcePolicy,
  SourceFailure,
} from '../src/capabilities/sources/index.js';
import { encodeTransfer, hdrChart, mapColor, resample } from './fixtures/hdr-color.js';
import { type Chart, chartSource, pq10 } from './fixtures/hdr-processing.js';
import {
  encodeAnimatedAvif,
  encodeAvif,
  hdrToolchainDir,
  markQualifiedBuild,
} from './fixtures/hdr-tools.js';
import { limitedSourceStorage } from './fixtures/native.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const Tester = createDefaultTesterBuilder().with(DockerTesterBuilder).with(S3TesterBuilder).build();
const tester = new Tester().withS3().withS3Bucket('hdr-inspection');
beforeAll(() => tester.setup(), 60000);
afterAll(() => tester.destroy());

const scratch: string[] = [];
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const digestOf = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const wallpaper = initialSourcePolicies.wallpaper;
const picture = initialSourcePolicies.picture;

async function storage(
  toolchainDir: string | undefined = hdrToolchainDir,
  animationLimits?: { readonly maxAnimationFrames: number; readonly maxAnimationPixels: number }
) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'hdr-inspection-test-'));
  scratch.push(stagingDir);
  const s3 = tester.getS3();
  const runtime = ManagedRuntime.make(
    limitedSourceStorage({
      endpoint: s3.endpoints.fromHost,
      region: 'us-east-1',
      accessKeyId: s3.options.accessKey,
      secretAccessKey: s3.options.secretKey,
      bucket: 'hdr-inspection',
      stagingDir,
      ...(toolchainDir ? { hdrToolchainDir: toolchainDir } : {}),
      ...(animationLimits ? { animationLimits } : {}),
    })
  );
  const inspect = async (id: string, body: Buffer, policy: SourcePolicy = wallpaper) => {
    await runtime.runPromise(SourceBytes.use((store) => store.put(id, body, digestOf(body))));
    return runtime.runPromise(MandatoryInspection.use((port) => port.inspect(id, policy)));
  };
  return { runtime, stagingDir, inspect };
}

/** A toolchain of the qualified revision whose tools record their process and then run
 * `script` instead of reading anything. */
async function stubToolchain(script: string) {
  const dir = await mkdtemp(join(tmpdir(), 'hdr-inspection-stub-'));
  scratch.push(dir);
  await mkdir(join(dir, 'bin'));
  await markQualifiedBuild(dir);
  for (const tool of ['avifdec', 'avifenc', 'ffmpeg']) {
    const path = join(dir, 'bin', tool);
    await writeFile(path, `#!/bin/sh\necho $$ > '${join(dir, 'pid')}'\n${script}\n`);
    await chmod(path, 0o755);
  }
  const toolProcess = () =>
    vi.waitFor(
      async () => {
        const pid = Number.parseInt(await readFile(join(dir, 'pid'), 'utf8'), 10);
        expect(pid).toBeGreaterThan(0);
        return pid;
      },
      { timeout: 5000, interval: 10 }
    );
  return { dir, toolProcess };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A 512 x 512 PQ picture without embedded metadata, as the picture crop writes it. */
function canonicalPicture(size = 512, privateMetadata = false) {
  const light = resample(hdrChart(true), size, size);
  return chartSource({ ...pq10, alpha: true }, 0, true, { privateMetadata }, light);
}

describe('mandatory inspection of HDR AVIF candidates', drivenAdapterIntegrationTests, () => {
  it.each([
    { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: false },
    { transfer: 'hlg', gamut: 'p3', bits: 12, alpha: true },
  ] satisfies Chart[])('admits a static $transfer AVIF with its verified facts', async (chart) => {
    const { runtime, stagingDir, inspect } = await storage();
    try {
      const body = await chartSource(chart);
      expect(await inspect(`cand-${chart.transfer}`, body)).toEqual({
        kind: 'verified',
        facts: {
          model: `hdr-${chart.transfer}-avif`,
          mimeType: 'image/avif',
          width: 96,
          height: 64,
          hasAlpha: chart.alpha,
          orientation: 1,
          digest: digestOf(body),
          byteLength: body.length,
        },
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports the displayed size and orientation of a rotated and mirrored AVIF', async () => {
    const { runtime, inspect } = await storage();
    try {
      const turned = await inspect('cand-turned', await chartSource(pq10, 0, true, { irot: 1 }));
      expect(turned).toMatchObject({ facts: { width: 64, height: 96, orientation: 8 } });
      const mirrored = await inspect('cand-mirror', await chartSource(pq10, 0, true, { imir: 1 }));
      expect(mirrored).toMatchObject({ facts: { width: 96, height: 64, orientation: 2 } });
      const both = await inspect(
        'cand-both',
        await chartSource(pq10, 0, true, { irot: 3, imir: 0 })
      );
      expect(both).toMatchObject({ facts: { width: 64, height: 96, orientation: 7 } });
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects AVIF models outside the static PQ and HLG class', async () => {
    const { runtime, stagingDir, inspect } = await storage();
    try {
      const signal = mapColor(hdrChart(false), (rgb) => encodeTransfer('pq', 'rec2020', rgb));
      const sdr = await encodeAvif(signal, {
        primaries: 1,
        transfer: 13,
        matrix: 0,
        bits: 10,
        alpha: false,
      });
      const rejected = { kind: 'rejected', reason: 'unsupported-source-model' };
      expect(await inspect('cand-sdr', sdr)).toEqual(rejected);
      expect(await inspect('cand-icc', await chartSource(pq10, 0, true, { icc: true }))).toEqual(
        rejected
      );
      expect(
        await inspect('cand-sequence', await chartSource(pq10, 0, true, { frames: 2 }))
      ).toEqual(rejected);
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects a damaged AVIF and one beyond the policy geometry', async () => {
    const { runtime, inspect } = await storage();
    try {
      const body = await chartSource(pq10);
      const damaged = Buffer.from(body);
      const payload = damaged.indexOf('mdat') + 4;
      damaged.fill(0xff, payload, payload + 64);
      expect(await inspect('cand-damaged', damaged)).toEqual({
        kind: 'rejected',
        reason: 'invalid-image',
      });
      const narrow = { ...wallpaper, admission: { ...wallpaper.admission, maxAxis: 80 } };
      expect(await inspect('cand-wide', body, narrow)).toEqual({
        kind: 'rejected',
        reason: 'geometry-limit',
      });
      const few = { ...wallpaper, admission: { ...wallpaper.admission, maxPixels: 6000 } };
      expect(await inspect('cand-large', body, few)).toEqual({
        kind: 'rejected',
        reason: 'geometry-limit',
      });
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects subsampled chroma signaled with the identity matrix, which no decoder converts', async () => {
    const { runtime, stagingDir, inspect } = await storage();
    try {
      const body = await chartSource(pq10, 9, true, { chroma: '420', privateMetadata: false });
      // The colour box holds primaries, transfer and matrix as 16-bit codes after its type.
      const matrix = body.indexOf('nclx') + 8;
      expect(body.readUInt16BE(matrix)).toBe(9);
      body.writeUInt16BE(0, matrix);
      expect(await inspect('cand-identity-420', body)).toEqual({
        kind: 'rejected',
        reason: 'unsupported-source-model',
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('rejects a long image sequence instead of decoding its frames', async () => {
    const { runtime, stagingDir, inspect } = await storage();
    try {
      const sequence = await chartSource(pq10, 0, true, { frames: 300 });
      expect(await inspect('cand-long-sequence', sequence)).toEqual({
        kind: 'rejected',
        reason: 'unsupported-source-model',
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('fails without rejecting the candidate when the decoder runs out of memory', async () => {
    const starved = await stubToolchain(
      "echo 'ERROR: Failed to decode image: Out of memory' >&2\nexit 1"
    );
    const { runtime, stagingDir, inspect } = await storage(starved.dir);
    try {
      const failed = await inspect('cand-starved', await chartSource(pq10)).then(
        () => undefined,
        (error: unknown) => String(error)
      );
      expect(failed).toContain('SourceFailure');
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('kills the running tool and removes the staged candidate on shutdown', async () => {
    const stalled = await stubToolchain('exec /bin/sleep 1000');
    const { runtime, stagingDir, inspect } = await storage(stalled.dir);
    const pending = inspect('cand-stalled', await chartSource(pq10)).catch(() => undefined);
    const pid = await stalled.toolProcess();
    await runtime.dispose();
    await pending;
    expect(alive(pid)).toBe(false);
    expect(await readdir(stagingDir)).toEqual([]);
  });

  it('admits only a canonical square without embedded metadata as a picture', async () => {
    const { runtime, inspect } = await storage();
    try {
      const canonical = await canonicalPicture();
      expect(await inspect('pic-canonical', canonical, picture)).toMatchObject({
        kind: 'verified',
        facts: { model: 'hdr-pq-avif', width: 512, height: 512, hasAlpha: true, orientation: 1 },
      });
      const noncanonical = { kind: 'rejected', reason: 'noncanonical-picture' };
      const small = { ...picture, admission: { ...picture.admission, squareSize: 96 } };
      expect(await inspect('pic-oblong', await chartSource(pq10), small)).toEqual(noncanonical);
      expect(await inspect('pic-metadata', await canonicalPicture(512, true), picture)).toEqual(
        noncanonical
      );
      const turned = await chartSource(
        pq10,
        0,
        true,
        { irot: 1, privateMetadata: false },
        resample(hdrChart(false), 512, 512)
      );
      expect(await inspect('pic-turned', turned, picture)).toEqual(noncanonical);
    } finally {
      await runtime.dispose();
    }
  });

  it('admits animated PQ AVIF through MandatoryInspection when policy allows it and enforces limits', async () => {
    const signal = mapColor(hdrChart(true), (rgb) => encodeTransfer('pq', 'rec2020', rgb));
    const squareSignal = mapColor(resample(hdrChart(true), 64, 64), (rgb) =>
      encodeTransfer('pq', 'rec2020', rgb)
    );
    const animPq = await encodeAnimatedAvif([signal, signal], {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 10,
      durations: [3, 7],
      repetitionCount: 2,
    });
    const animHlg = await encodeAnimatedAvif([signal, signal], {
      primaries: 9,
      transfer: 18,
      matrix: 0,
      bits: 10,
      alpha: true,
      timescale: 10,
      durations: [3, 7],
      repetitionCount: 'infinite',
    });
    const canonicalSquareAnim = await encodeAnimatedAvif([squareSignal, squareSignal], {
      primaries: 9,
      transfer: 16,
      matrix: 0,
      bits: 10,
      alpha: true,
      privateMetadata: false,
      timescale: 10,
      durations: [5, 5],
      repetitionCount: 'infinite',
    });
    const animatedPicture: SourcePolicy = {
      ...picture,
      admission: {
        ...picture.admission,
        squareSize: 64,
        sourceModels: [...picture.admission.sourceModels, 'animated-hdr-pq-avif'],
      },
    };
    const animatedTemporary: SourcePolicy = {
      ...wallpaper,
      admission: {
        ...wallpaper.admission,
        sourceModels: [...wallpaper.admission.sourceModels, 'animated-hdr-pq-avif'],
      },
    };

    const { runtime, stagingDir, inspect } = await storage();
    try {
      expect(await inspect('anim-pq-temp', animPq, animatedTemporary)).toEqual({
        kind: 'verified',
        facts: {
          model: 'animated-hdr-pq-avif',
          mimeType: 'image/avif',
          width: 96,
          height: 64,
          hasAlpha: true,
          orientation: 1,
          animation: { frames: 2, loop: 3, delaysMs: [300, 700] },
          digest: digestOf(animPq),
          byteLength: animPq.length,
        },
      });
      expect(await inspect('anim-hlg', animHlg, animatedTemporary)).toEqual({
        kind: 'rejected',
        reason: 'unsupported-source-model',
      });
      expect(await inspect('anim-pic-ok', canonicalSquareAnim, animatedPicture)).toMatchObject({
        kind: 'verified',
        facts: {
          model: 'animated-hdr-pq-avif',
          width: 64,
          height: 64,
          orientation: 1,
          animation: { frames: 2, loop: 0, delaysMs: [500, 500] },
        },
      });
      expect(await inspect('anim-pic-oblong', animPq, animatedPicture)).toEqual({
        kind: 'rejected',
        reason: 'noncanonical-picture',
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }

    const tightFrames = await storage(hdrToolchainDir, {
      maxAnimationFrames: 1,
      maxAnimationPixels: 50000000,
    });
    try {
      expect(await tightFrames.inspect('anim-frames-cap', animPq, animatedTemporary)).toEqual({
        kind: 'rejected',
        reason: 'geometry-limit',
      });
    } finally {
      await tightFrames.runtime.dispose();
    }

    const tightPixels = await storage(hdrToolchainDir, {
      maxAnimationFrames: 100,
      maxAnimationPixels: 96 * 64,
    });
    try {
      expect(await tightPixels.inspect('anim-pixels-cap', animPq, animatedTemporary)).toEqual({
        kind: 'rejected',
        reason: 'geometry-limit',
      });
    } finally {
      await tightPixels.runtime.dispose();
    }
  });

  it('admits no AVIF without the qualified toolchain build', async () => {
    const { runtime, inspect } = await storage('');
    try {
      expect(await inspect('cand-no-tools', await chartSource(pq10))).toEqual({
        kind: 'rejected',
        reason: 'unsupported-source-model',
      });
    } finally {
      await runtime.dispose();
    }
  });
});

describe('supplementary inspection of HDR AVIF Sources', drivenAdapterIntegrationTests, () => {
  const stored = new Map<string, Buffer>();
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
          close: () => Effect.void,
          closed: Effect.void,
        });
      }),
  };

  async function inspector(toolchainDir: string | undefined = hdrToolchainDir) {
    const stagingDir = await mkdtemp(join(tmpdir(), 'hdr-supplementary-test-'));
    scratch.push(stagingDir);
    const runtime = ManagedRuntime.make(
      supplementaryInspectorLayer({
        timeoutMs: 60000,
        stagingDir,
        ...(toolchainDir ? { hdrToolchainDir: toolchainDir } : {}),
      }).pipe(Layer.provide(Layer.merge(nativeWorkLayer(), Layer.succeed(SourceBytes, bytes))))
    );
    const inspect = (sourceId: string, body: Buffer, facts: Partial<SourceFacts> = {}) => {
      stored.set(sourceId, body);
      return runtime.runPromise(
        SupplementaryInspector.use((port) =>
          port.inspect({
            id: sourceId,
            assetId: 'asset_hdr',
            sourceId,
            leaseId: 'lease',
            attempts: 1,
            facts: {
              model: 'hdr-pq-avif',
              mimeType: 'image/avif',
              width: 96,
              height: 64,
              byteLength: body.length,
              digest: digestOf(body),
              ...facts,
            },
          })
        )
      );
    };
    return { runtime, stagingDir, inspect };
  }

  it('reads range, gamut, coded depth and alpha coverage', async () => {
    const { runtime, stagingDir, inspect } = await inspector();
    try {
      expect(await inspect('opaque', await chartSource(pq10))).toEqual({
        kind: 'inspected',
        facts: {
          range: 'hdr',
          gamut: 'rec2020',
          depth: { kind: 'single', bits: 10 },
          alpha: 'opaque',
        },
      });
      const hlg = { transfer: 'hlg', gamut: 'p3', bits: 12, alpha: true } as const;
      expect(await inspect('fractional', await chartSource(hlg))).toEqual({
        kind: 'inspected',
        facts: {
          range: 'hdr',
          gamut: 'p3',
          depth: { kind: 'single', bits: 12 },
          alpha: 'fractional',
        },
      });
      const solid = hdrChart(true);
      for (let i = 3; i < solid.data.length; i += 4) solid.data[i] = 1;
      const opaqueAlpha = await chartSource({ ...pq10, alpha: true }, 0, true, {}, solid);
      expect(await inspect('alpha-plane', opaqueAlpha)).toMatchObject({
        facts: { alpha: 'opaque' },
      });
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('leaves an AVIF outside the HDR class and any AVIF without the toolchain uninspectable', async () => {
    const withTools = await inspector();
    const withoutTools = await inspector('');
    try {
      const profiled = await chartSource(pq10, 0, true, { icc: true });
      expect(await withTools.inspect('profiled', profiled)).toEqual({ kind: 'uninspectable' });
      expect(await withoutTools.inspect('no-tools', await chartSource(pq10))).toEqual({
        kind: 'uninspectable',
      });
    } finally {
      await withTools.runtime.dispose();
      await withoutTools.runtime.dispose();
    }
  });

  it('fails when the Source bytes differ from their facts', async () => {
    const { runtime, stagingDir, inspect } = await inspector();
    try {
      const failed = await inspect('tampered', await chartSource(pq10), {
        digest: 'f'.repeat(64),
      }).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(String(failed)).toContain('InspectionFailure');
      expect(await readdir(stagingDir)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });
});
