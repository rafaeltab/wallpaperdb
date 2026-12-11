export interface RenditionLimits {
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly maxPixels: number;
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
  /** Animated output decodes, shapes and encodes every frame of its Source. */
  readonly maxAnimationFrames: number;
  /** Frames times displayed Source pixels per frame. */
  readonly maxAnimationPixels: number;
}

/** Fidelity a stored-input processing path must show against direct Source processing of the
 * same request before it qualifies. Lossy outputs compare both results with the unencoded direct
 * resize; lossless outputs, which direct processing reproduces exactly, compare the reused
 * result with it. Errors are 8-bit levels at the 99.9th percentile of channel differences. */
export interface ReuseQualityGate {
  readonly lossyMaxPsnrLossDb: number;
  readonly lossyMaxP999IncreaseLevels: number;
  readonly losslessMinPsnrDb: number;
  readonly losslessMaxP999Levels: number;
}
export const initialReuseQualityGate: ReuseQualityGate = {
  lossyMaxPsnrLossDb: 0.5,
  lossyMaxP999IncreaseLevels: 4,
  losslessMinPsnrDb: 48,
  losslessMaxP999Levels: 4,
};
export function resolveReuseQualityGate(input: Partial<ReuseQualityGate> = {}): ReuseQualityGate {
  return { ...initialReuseQualityGate, ...input };
}
/** Author policy values are admission limits, never measured native processing budgets. */
export interface SourcePolicy {
  readonly maxActiveSources: number;
  readonly maxCandidates: number;
  readonly aspectRatioTolerance: number;
  readonly operations: readonly ('add' | 'replace-one' | 'replace-set')[];
  readonly admission: {
    readonly maxBytes: number;
    readonly maxPixels: number;
    readonly maxAxis: number;
    readonly squareSize?: number;
    readonly sourceModels: readonly string[];
  };
  readonly retention: { readonly evidenceMs: number; readonly candidateMs: number };
  readonly temporaryInput: { readonly maxBytes: number; readonly abandonedMs: number };
}
export interface SourceOperations {
  readonly readLifetimeMs: number;
  readonly reclamationTimeoutMs: number;
}
/** Confirmed 64 MiB generated wallpaper cap and measured proportional SDR resize limits
 * (scripts/measure-renditions.ts: 100 MP inputs to 8K/33.18 MP stayed under 3.8 s and 450 MiB RSS).
 * Animation limits keep the measured worst frame work, noisy GIF at 0.24 us per decoded pixel and
 * 0.65 ms per frame, near 12 s. */
export const initialRenditionLimits: RenditionLimits = {
  maxWidth: 7680,
  maxHeight: 7680,
  maxPixels: 33177600,
  maxOutputBytes: 67108864,
  timeoutMs: 30000,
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
  };
}
/** One owner for operational normalization, shared by trusted configuration and
 * direct capability/adapter consumers. These ceilings do not qualify capacity. */
export function resolveSourceOperations(input: Partial<SourceOperations> = {}): SourceOperations {
  return {
    readLifetimeMs: input.readLifetimeMs ?? 300000,
    reclamationTimeoutMs: input.reclamationTimeoutMs ?? 5000,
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
      sourceModels: ['sdr-webp', 'animated-sdr-webp'],
    },
    retention: { evidenceMs: 2592000000, candidateMs: 86400000 },
    temporaryInput: { maxBytes: 52428800, abandonedMs: 86400000 },
  },
} satisfies Record<string, SourcePolicy>;
