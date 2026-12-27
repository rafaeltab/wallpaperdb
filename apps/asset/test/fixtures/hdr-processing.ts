import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { nativeWorkLayer } from '../../src/adapters/native/index.js';
import { renditionProcessorLayer } from '../../src/adapters/sources/index.js';
import {
  MaterializedBytes,
  type RenditionProcessingJob,
  SourceBytes,
  type SourceBytesPort,
  SourceFailure,
} from '../../src/capabilities/sources/index.js';
import { controlledMaterializedBytes } from './controlled-sources.js';
import {
  encodeTransfer,
  type Gamut,
  hdrChart,
  mapColor,
  type Raster,
  type Transfer,
} from './hdr-color.js';
import { type AvifEncoding, encodeAvif, hdrToolchainDir } from './hdr-tools.js';

export const primaries = { p3: 12, rec2020: 9 } as const;
export const transfers = { pq: 16, hlg: 18 } as const;

const stored = new Map<string, Buffer>();
const stagingDirs: string[] = [];
const streams = new Map<string, (body: Buffer) => AsyncIterable<Uint8Array>>();

/** Replaces how the stored bytes of one Source are delivered to the processor. */
export function deliverSource(
  sourceId: string,
  stream: (body: Buffer) => AsyncIterable<Uint8Array>
) {
  streams.set(sourceId, stream);
}

/** Removes every directory the fixtures created; call it after each test. */
export async function removeHdrScratch() {
  await Promise.all(stagingDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

/** A scratch directory removed by `removeHdrScratch`. */
export async function hdrScratchDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  stagingDirs.push(dir);
  return dir;
}

const sourceBytes: SourceBytesPort = {
  put: () => Effect.die('unused'),
  readCandidate: () => Effect.die('unused'),
  prepare: () => Effect.die('unused'),
  read: (sourceId) =>
    Effect.suspend(() => {
      const body = stored.get(sourceId);
      if (!body) return Effect.fail(new SourceFailure({ operation: 'read-original', cause: null }));
      return Effect.succeed({
        bytes:
          streams.get(sourceId)?.(body) ??
          (async function* () {
            yield body;
          })(),
        close: () => Effect.void,
        closed: Effect.void,
      });
    }),
};

export async function createRuntime(
  toolchainDir: string | undefined = hdrToolchainDir,
  timeoutMs = 60000,
  maxFiles = 2
) {
  const stagingDir = await mkdtemp(join(tmpdir(), 'hdr-avif-test-staging-'));
  stagingDirs.push(stagingDir);
  const native = nativeWorkLayer({ maxFiles, maxBackgroundFiles: 1 });
  const runtime = ManagedRuntime.make(
    Layer.merge(
      renditionProcessorLayer({
        timeoutMs,
        stagingDir,
        ...(toolchainDir ? { hdrToolchainDir: toolchainDir } : {}),
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            native,
            Layer.succeed(SourceBytes, sourceBytes),
            Layer.succeed(MaterializedBytes, controlledMaterializedBytes(new Map()))
          )
        )
      ),
      native
    )
  );
  return { runtime, stagingDir };
}
export interface Chart {
  readonly transfer: Transfer;
  readonly gamut: Gamut;
  readonly bits: 8 | 10 | 12;
  readonly alpha: boolean;
}

export async function chartSource(
  chart: Chart,
  matrix = 0,
  fullRange = true,
  extra: Partial<
    Pick<AvifEncoding, 'icc' | 'clli' | 'irot' | 'imir' | 'frames' | 'chroma' | 'privateMetadata'>
  > = {},
  light: Raster = hdrChart(chart.alpha)
) {
  const signal = mapColor(light, (rgb) => encodeTransfer(chart.transfer, chart.gamut, rgb));
  return encodeAvif(signal, {
    primaries: primaries[chart.gamut],
    transfer: transfers[chart.transfer],
    matrix,
    bits: chart.bits,
    alpha: chart.alpha,
    fullRange,
    privateMetadata: true,
    ...extra,
  });
}

export function job(
  sourceId: string,
  body: Buffer,
  chart: Chart,
  target: Pick<RenditionProcessingJob, 'width' | 'height' | 'framing'>,
  facts: Partial<RenditionProcessingJob['sourceFacts']> = {}
): RenditionProcessingJob {
  stored.set(sourceId, body);
  return {
    assetId: 'asset_hdr',
    sourceId,
    sourceFacts: {
      model: 'hdr-avif',
      mimeType: 'image/avif',
      width: 96,
      height: 64,
      byteLength: body.length,
      digest: createHash('sha256').update(body).digest('hex'),
      hasAlpha: chart.alpha,
      orientation: 1,
      ...facts,
    },
    path: 'hdr-resize',
    format: 'avif',
    mimeType: 'image/avif',
    ...target,
    contentWidth: target.width,
    contentHeight: target.height,
    motion: 'static',
    range: 'hdr',
    gamut: chart.gamut,
    depth: { kind: 'single', bits: chart.bits },
    alpha: chart.alpha ? 'fractional' : 'opaque',
    gamutOperation: 'keep',
    alphaOperation: { kind: 'keep' },
    maxOutputBytes: 64 * 1024 * 1024,
    readExpiresAt: Date.now() + 60000,
  };
}

export async function drain(bytes: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of bytes) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export const pq10: Chart = { transfer: 'pq', gamut: 'rec2020', bits: 10, alpha: false };
export const half = { width: 48, height: 32, framing: 'proportional' } as const;
