import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import type {
  MaterializedRendition,
  RenditionFormat,
  RenditionProcessingJob,
  RenditionProcessingResult,
} from '../../src/capabilities/sources/index.js';

const mimeTypes = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
} as const;

/** The record of stored static, opaque, 8-bit sRGB SDR `bytes` that the `sdr-hq-1` profile made
 * from authored SDR pixels. */
export function storedOutput(input: {
  readonly materializedId: string;
  readonly sourceId: string;
  readonly sourceDigest: string;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly format: RenditionFormat;
}): MaterializedRendition {
  return {
    materializedId: input.materializedId,
    sourceId: input.sourceId,
    sourceDigest: input.sourceDigest,
    profileRevision: 'sdr-hq-1',
    provenance: {
      path: 'sdr-resize',
      sdrPrecedence: 'authored-sdr',
      privacy: 'generated-output-1',
    },
    facts: {
      width: input.width,
      height: input.height,
      format: input.format,
      mimeType: mimeTypes[input.format],
      byteLength: input.bytes.byteLength,
      digest: createHash('sha256').update(input.bytes).digest('hex'),
      motion: 'static',
      range: 'sdr',
      gamut: 'srgb',
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      orientation: 1,
    },
  };
}

/** Processed output with facts that deliver the job exactly. */
export function processed(job: RenditionProcessingJob): Effect.Effect<RenditionProcessingResult> {
  const payload = new TextEncoder().encode(`${job.sourceId}:${job.width}x${job.height}`);
  return Effect.succeed({
    kind: 'processed',
    facts: {
      width: job.width,
      height: job.height,
      format: job.format,
      mimeType: job.mimeType,
      byteLength: payload.byteLength,
      digest: createHash('sha256').update(payload).digest('hex'),
      motion: job.motion,
      range: job.range,
      gamut: job.gamut,
      depth: job.depth,
      alpha: job.alpha,
      orientation: 1,
    },
    bytes: (async function* () {
      yield payload;
    })(),
    close: () => Effect.void,
    closed: Effect.void,
  });
}
