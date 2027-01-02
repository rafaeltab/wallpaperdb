import type {
  DescribedPolicy,
  RenditionLimits,
  ReuseQualityGate,
  SourceOperations,
  SourcePolicy,
} from './contract.js';
import {
  hdrCropAnimationLimits,
  maxGainMapJpegPixels,
  maxHdrSourcePixels,
} from './processing-rules.js';
import { initialMaterialization } from './initial-materialization.js';
export const initialReuseQualityGate: ReuseQualityGate = {
  lossyMaxPsnrLossDb: 0.5,
  lossyMaxP999IncreaseLevels: 4,
  losslessMinPsnrDb: 48,
  losslessMaxP999Levels: 4,
};
export function resolveReuseQualityGate(input: Partial<ReuseQualityGate> = {}): ReuseQualityGate {
  return { ...initialReuseQualityGate, ...input };
}
/** Measured worst admitted wallpaper inspection path: 0.75 s and 340 MiB child RSS
 * (scripts/measure-inspection.ts). Shared by authority config and mandatory intake probing. */
export const initialInspectionTimeoutMs = 30000;

/** Confirmed 64 MiB generated wallpaper cap and measured proportional SDR resize and
 * materialization limits (scripts/measure-renditions.ts and scripts/measure-materialization.ts:
 * 100 MP resizes stayed under 4.2 s and 450 MiB child RSS; boundary sdr-hq-2 AVIF peaked at
 * 29.2 s for 100 MP -> 4K and 24.8 s / 1,385 MiB child RSS / 60.95 MiB output for 8K -> 8K
 * alone, growing 12-21% beside foreground work, so the 60 s deadline keeps ~2x headroom alone
 * and ~1.7x beside foreground without lowering dimensions or quality). Animation limits keep the
 * measured worst frame work, noisy 190-frame WebP at 16.3 s / 219 MiB scratch and noisy GIF near
 * 12 s, well within 60 s. */
export const initialRenditionLimits: RenditionLimits = {
  maxWidth: 7680,
  maxHeight: 7680,
  maxPixels: 33177600,
  maxOutputBytes: 67108864,
  timeoutMs: 60000,
  maxAnimationFrames: 10000,
  maxAnimationPixels: 50000000,
};
export function resolveRenditionLimits(input: Partial<RenditionLimits> = {}): RenditionLimits {
  return {
    maxWidth: input.maxWidth ?? initialRenditionLimits.maxWidth,
    maxHeight: input.maxHeight ?? initialRenditionLimits.maxHeight,
    maxPixels: input.maxPixels ?? initialRenditionLimits.maxPixels,
    maxOutputBytes: input.maxOutputBytes ?? initialRenditionLimits.maxOutputBytes,
    timeoutMs: input.timeoutMs ?? initialRenditionLimits.timeoutMs,
    maxAnimationFrames: input.maxAnimationFrames ?? initialRenditionLimits.maxAnimationFrames,
    maxAnimationPixels: input.maxAnimationPixels ?? initialRenditionLimits.maxAnimationPixels,
    ...(input.hdrAnimation ? { hdrAnimation: input.hdrAnimation } : {}),
  };
}
const without = (policy: SourcePolicy, models: RegExp): SourcePolicy => ({
  ...policy,
  admission: {
    ...policy.admission,
    sourceModels: policy.admission.sourceModels.filter((model) => !models.test(model)),
  },
});
/** Leaves out the models that only the HDR tools can read. */
export const withoutHdrToolModels = (policy: SourcePolicy): SourcePolicy =>
  without(policy, /^(animated-)?hdr-/);
/** Leaves out every HDR model, including gain-map JPEG. */
export const withoutHdrModels = (policy: SourcePolicy): SourcePolicy =>
  without(policy, /^((animated-)?hdr|gain-map)-/);
export const describePolicy = (
  policy: SourcePolicy,
  { revision }: { readonly revision: string },
  limits: RenditionLimits
): DescribedPolicy => {
  const hdrCrop = hdrCropAnimationLimits(limits);
  return {
    kind: 'policy',
    policy,
    animation: { maxFrames: limits.maxAnimationFrames, maxPixels: limits.maxAnimationPixels },
    temporaryInput: {
      maxPixels: maxHdrSourcePixels,
      maxGainMapPixels: maxGainMapJpegPixels,
      animation: {
        maxFrames: hdrCrop.maxAnimationFrames,
        maxPixels: hdrCrop.maxAnimationPixels,
      },
    },
    revision,
  };
};
/** One owner for operational normalization, shared by trusted configuration and direct
 * capability/adapter consumers. Defaults bound single transfers to 30 s, simultaneous storage
 * transfers to 32 (covering 2 native reads, materialization put, inspection and concurrent
 * exact-byte deliveries) and staged output files to 256 MiB (4x the 64 MiB output cap; measured
 * worst output is 60.95 MiB). These ceilings do not qualify production capacity sizing. */
export function resolveSourceOperations(input: Partial<SourceOperations> = {}): SourceOperations {
  return {
    readLifetimeMs: input.readLifetimeMs ?? 300000,
    reclamationTimeoutMs: input.reclamationTimeoutMs ?? 5000,
    transferTimeoutMs: input.transferTimeoutMs ?? 30000,
    maxConcurrentTransfers: input.maxConcurrentTransfers ?? 32,
    maxStagedBytes: input.maxStagedBytes ?? 268435456,
  };
}
export const initialSourcePolicies = {
  wallpaper: {
    maxActiveSources: 16,
    maxCandidates: 2,
    aspectRatioTolerance: 0.03,
    operations: ['add', 'replace-one'],
    admission: {
      maxBytes: 52428800,
      maxPixels: 100000000,
      maxAxis: 20000,
      sourceModels: ['sdr-jpeg', 'sdr-png', 'sdr-webp'],
    },
    retention: { evidenceMs: 604800000, candidateMs: 86400000 },
    temporaryInput: { maxBytes: 52428800, abandonedMs: 86400000 },
    materialization: initialMaterialization.wallpaper,
  },
  picture: {
    maxActiveSources: 1,
    maxCandidates: 2,
    aspectRatioTolerance: 0.03,
    operations: ['add', 'replace-set'],
    admission: {
      maxBytes: 5242880,
      maxPixels: 262144,
      maxAxis: 512,
      squareSize: 512,
      sourceModels: [
        'sdr-webp',
        'animated-sdr-webp',
        'hdr-pq-avif',
        'hdr-hlg-avif',
        'animated-hdr-pq-avif',
        'gain-map-iso-jpeg',
        'gain-map-ultra-hdr-jpeg',
        'gain-map-apple-jpeg',
        'gain-map-apple-maker-note-jpeg',
      ],
    },
    retention: { evidenceMs: 2592000000, candidateMs: 86400000 },
    temporaryInput: { maxBytes: 52428800, abandonedMs: 86400000 },
    materialization: initialMaterialization.picture,
  },
} satisfies Record<
  string,
  SourcePolicy & { readonly materialization: { readonly renditions: readonly object[] } }
>;
