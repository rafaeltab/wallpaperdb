import { createHash } from 'node:crypto';
import type {
  MaterializedRendition,
  RenditionFormat,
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
