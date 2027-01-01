export interface SourceOperations {
  readonly readLifetimeMs: number;
  readonly reclamationTimeoutMs: number;
  readonly transferTimeoutMs: number;
  readonly maxConcurrentTransfers: number;
  readonly maxStagedBytes: number;
}
export interface AnimationLimits {
  /** Animated output decodes, shapes and encodes every frame of its Source. */
  readonly maxAnimationFrames: number;
  /** Frames times displayed Source pixels per frame. */
  readonly maxAnimationPixels: number;
}
/** The configured animation limits, with the ceiling animated HDR has under them. */
export interface ConfiguredAnimationLimits extends AnimationLimits {
  /** What the configured staged-byte budget can hold. Without it, what the default one can. */
  readonly hdrAnimation?: AnimationLimits;
}
export interface RenditionLimits extends ConfiguredAnimationLimits {
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly maxPixels: number;
  readonly maxOutputBytes: number;
  readonly timeoutMs: number;
}
/** Fidelity a stored-input path must show against direct Source processing of the same
 * request to qualify. Lossy outputs compare both results with the unencoded direct
 * resize; lossless outputs, which direct processing reproduces exactly, compare the reused
 * result with it. Errors are 8-bit levels at the 99.9th percentile of channel differences. */
export interface ReuseQualityGate {
  readonly lossyMaxPsnrLossDb: number;
  readonly lossyMaxP999IncreaseLevels: number;
  readonly losslessMinPsnrDb: number;
  readonly losslessMaxP999Levels: number;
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
    /** Takes a gain-map JPEG with data after its images, which only a crop leaves behind. */
    readonly ignoreAppendedData?: true;
  };
  readonly retention: { readonly evidenceMs: number; readonly candidateMs: number };
  readonly temporaryInput: { readonly maxBytes: number; readonly abandonedMs: number };
}
/** What a client needs to prepare a Source that is accepted and displays. */
export interface DescribedPolicy {
  readonly kind: 'policy';
  readonly policy: SourcePolicy;
  /** An animated Source above either limit is accepted, but has no animated Renditions. */
  readonly animation: { readonly maxFrames: number; readonly maxPixels: number };
  /** The largest temporary picture that can be cropped, next to the policy's byte limit. */
  readonly temporaryInput: {
    readonly maxPixels: number;
    /** The same for a gain-map JPEG, which does not need the HDR tools. */
    readonly maxGainMapPixels: number;
    readonly animation: { readonly maxFrames: number; readonly maxPixels: number };
  };
  readonly revision: string;
}
