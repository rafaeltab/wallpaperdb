import type { SourceFacts } from './candidates.js';
import type {
  RenditionAlpha,
  RenditionAlphaOperation,
  RenditionColor,
  RenditionGamut,
  RenditionGamutOperation,
  RenditionMotion,
  RenditionRange,
} from './characteristics.js';
import type { AnimationLimits, ConfiguredAnimationLimits } from './limits.js';
import type { MaterializedProvenance, QualifiedPathKind, StoredProfile } from './materialized.js';
import type { RenditionRequest } from './rendition-request.js';

export type SourceDepth =
  | { readonly kind: 'single'; readonly bits: number }
  | { readonly kind: 'gain-map'; readonly baseBits: number; readonly mapBits: number };
/** Supplementary Source facts. Null is an explicit unknown, never an assumed value. */
export interface SupplementaryFacts {
  readonly range: 'sdr' | 'hdr' | null;
  readonly gamut: 'srgb' | 'p3' | 'rec2020' | null;
  readonly depth: SourceDepth | null;
  readonly alpha: 'opaque' | 'binary' | 'fractional' | null;
}
export type RenditionFormat = Exclude<RenditionRequest['format'], 'preserve' | 'inherit'>;
export type RenditionFraming = 'proportional' | 'contain' | 'cover' | 'fill';
export interface ResolvedRenditionGeometry {
  readonly width: number;
  readonly height: number;
  readonly exact: boolean;
  readonly fullFrameProportional: boolean;
  readonly framing: 'exact' | RenditionFraming;
  readonly contentWidth: number;
  readonly contentHeight: number;
}
/** One jointly qualified output combination of a Source, as published in capabilities. */
export interface QualifiedOutput {
  readonly format: RenditionFormat;
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
  /** Fits the path accepts; defaults to all fits. */
  readonly fits?: readonly NonNullable<RenditionRequest['fit']>[];
  readonly animationLimits?: AnimationLimits;
}
export interface RenditionProcessingFacts {
  readonly width: number;
  readonly height: number;
  readonly format: RenditionFormat;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly digest: string;
  readonly motion: RenditionMotion;
  readonly range: RenditionRange | null;
  readonly gamut: RenditionGamut | null;
  readonly depth: SourceDepth | null;
  readonly alpha: RenditionAlpha | null;
  readonly orientation: number;
  /** Present exactly when the output is animated. */
  readonly animation?: SourceFacts['animation'];
}
export interface AcceptedSource {
  readonly sourceId: string;
  readonly facts: SourceFacts;
  readonly layout: 'asset-layout-1';
}
/** A stored Generated rendition of one Source. It is recorded only after its bytes are durable,
 * with the actual facts of those bytes and the encoding profile that produced them. */
export interface MaterializedRendition {
  /** Immutable identity: 64 lowercase hexadecimal characters. */
  readonly materializedId: string;
  readonly sourceId: string;
  /** Digest of the Source bytes it was generated from. */
  readonly sourceDigest: string;
  readonly profileRevision: string;
  readonly facts: RenditionProcessingFacts;
  readonly provenance: MaterializedProvenance;
}
export interface QualifiedRenditionTarget {
  readonly width: number;
  readonly height: number;
  readonly exactGeometry: boolean;
  readonly format: RenditionFormat;
  readonly mimeType: string;
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth:
    | { readonly kind: 'auto' }
    | { readonly kind: 'exact'; readonly depth: SourceDepth };
  readonly transparency:
    | { readonly kind: 'preserve-alpha'; readonly alpha: RenditionAlpha }
    | { readonly kind: 'coerce' }
    | { readonly kind: 'background'; readonly color: RenditionColor };
  readonly fit?: RenditionRequest['fit'];
  readonly padding?: RenditionRequest['padding'];
  readonly framing: RenditionFraming;
  readonly contentWidth: number;
  readonly contentHeight: number;
}
export interface QualifiedRenditionPath {
  readonly path: QualifiedPathKind;
  readonly format: RenditionFormat;
  readonly mimeType: string;
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
  readonly gamutOperation: RenditionGamutOperation;
  readonly alphaOperation: RenditionAlphaOperation;
}
export interface RenditionQualificationInput {
  readonly source: AcceptedSource;
  readonly supplementary: SupplementaryFacts;
  readonly target: QualifiedRenditionTarget;
}
export interface RenditionPotentialInput {
  readonly source: AcceptedSource;
  readonly request: RenditionRequest;
  readonly reference: AcceptedSource;
  readonly target: Pick<ResolvedRenditionGeometry, 'width' | 'height' | 'exact' | 'framing'>;
  readonly sourceSup: SupplementaryFacts | null;
  readonly refSup: SupplementaryFacts | null;
}
export interface RenditionQualification {
  readonly qualify: (input: RenditionQualificationInput) => QualifiedRenditionPath | undefined;
  readonly mayQualify: (input: RenditionPotentialInput) => boolean;
  /** Distinct outputs at full frame; animated ones need animation limits. */
  readonly outputs: (
    facts: SourceFacts,
    supplementary: SupplementaryFacts | null,
    limits: ConfiguredAnimationLimits
  ) => readonly QualifiedOutput[];
}
export interface RenditionProcessingJob {
  readonly assetId: string;
  readonly sourceId: string;
  readonly sourceFacts: SourceFacts;
  /** A stored Materialized input of the Source, decoded instead of the Source bytes. */
  readonly input?: MaterializedRendition;
  readonly path: QualifiedPathKind;
  readonly format: RenditionFormat;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly framing: RenditionFraming;
  readonly contentWidth: number;
  readonly contentHeight: number;
  readonly padding?: RenditionRequest['padding'];
  readonly motion: RenditionMotion;
  readonly range: RenditionRange;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
  readonly gamutOperation: RenditionGamutOperation;
  readonly alphaOperation: RenditionAlphaOperation;
  readonly maxOutputBytes: number;
  readonly readExpiresAt: number;
  /** Set for stored output: encodes with this stored profile as background native work,
   * rather than serving a waiting request with the on-request encoding. */
  readonly storedProfile?: StoredProfile;
}
/** What an HDR AVIF job writes: AVIF keeping the Source transfer or mapped to SDR, or a
 * qualified SDR still/animated format with its coded depth and MIME type. */
export type HdrJobOutput =
  | { readonly format: 'avif'; readonly bits: 8 | 10 | 12; readonly toSdr: boolean }
  | {
      readonly format: 'webp' | 'jpg' | 'png';
      readonly bits: 8 | 16;
      readonly mimeType: 'image/webp' | 'image/jpeg' | 'image/png';
    };
export type QualifiedJobTarget =
  | { readonly kind: 'sdr'; readonly depthBits: 8 | 16 }
  | { readonly kind: 'gain-map-base' }
  | { readonly kind: 'hdr-avif'; readonly output: HdrJobOutput };
/** Cohesive processing support driving capability snapshots, rendition planning, and processor
 * job classification from one set of qualified paths and limits. */
export interface ProcessingSupport extends RenditionQualification {
  readonly classifyJob: (job: RenditionProcessingJob) => QualifiedJobTarget | undefined;
}
