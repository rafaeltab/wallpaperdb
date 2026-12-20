import { Context, Data, type Effect } from 'effect';
import type { OwnedAsset, Owner, CommandContext } from '../lifecycle/index.js';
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
export class SourceFailure extends Data.TaggedError('SourceFailure')<{
  readonly operation: string;
  readonly cause: unknown;
  /** Set when the request's deadline or service shutdown ended the work, not its input. */
  readonly bound?: 'deadline' | 'shutdown';
  /** Set when retrying cannot help, such as bytes or facts the processor rejects. */
  readonly persistent?: true;
}> {}
export interface SourceFacts {
  readonly model: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly digest: string;
  readonly animation?: {
    readonly frames: number;
    readonly loop: number;
    readonly delaysMs: readonly number[];
  };
  readonly hasAlpha?: boolean;
  readonly orientation?: number;
}
/** The one list of selector values shared by the parser, types and published schema. */
export const renditionSelectors = {
  format: ['jpg', 'png', 'webp', 'avif', 'gif', 'preserve', 'inherit'],
  fit: ['inside', 'contain', 'cover', 'fill'],
  motion: ['preserve', 'inherit', 'static', 'animated'],
  range: ['preserve', 'inherit', 'sdr', 'hdr'],
  gamut: ['preserve', 'inherit', 'srgb', 'p3', 'rec2020'],
  depth: [8, 10, 12, 16],
} as const;
type Selector<K extends keyof typeof renditionSelectors> = (typeof renditionSelectors)[K][number];
export type RenditionColor = `#${string}`;
/** A normalized Rendition request. Omitted fit selects no automatic mode; omitted depth
 * (`auto`) differs from explicit depth preservation. Padding is present only for contain. */
export interface RenditionRequest {
  readonly width: number | 'preserve' | 'inherit';
  readonly height: number | 'preserve' | 'inherit';
  readonly format: Selector<'format'>;
  readonly fit?: Selector<'fit'>;
  readonly padding?: RenditionColor | 'transparent';
  readonly motion: Selector<'motion'>;
  readonly range: Selector<'range'>;
  readonly gamut: Selector<'gamut'>;
  readonly depth: 'auto' | 'preserve' | 'inherit' | Selector<'depth'>;
  readonly transparency: 'preserve' | 'inherit' | 'coerce' | RenditionColor;
}
export type RenditionRequestNormalization =
  | { readonly kind: 'valid'; readonly request: RenditionRequest }
  | { readonly kind: 'invalid'; readonly reason: string };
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
/** `facts` are the latest usable facts. Reinspection retains them until explicitly invalidated. */
export interface SourceInspection {
  readonly status: 'pending' | 'inspected' | 'uninspectable' | 'failed';
  /** Earliest time, in epoch milliseconds, a pending inspection can finish or retry. */
  readonly retryAt?: number;
  readonly facts: SupplementaryFacts | null;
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
export type RenditionMotion = 'static' | 'animated';
export type RenditionRange = 'sdr' | 'hdr';
export type RenditionGamut = 'srgb' | 'p3' | 'rec2020';
export type RenditionAlpha = 'opaque' | 'binary' | 'fractional';
export type QualifiedPathKind = 'sdr-resize' | 'embedded-sdr-base' | 'hdr-to-sdr' | 'convert';
/** How a qualified path keeps the Source's primaries: `keep` retains the Source encoding and
 * profile, `convert` transforms the pixels into the output gamut's profile. */
export type RenditionGamutOperation = 'keep' | 'convert';
/** How a qualified path treats Source alpha: `keep` retains it, `drop` removes it while
 * retaining the underlying color channels, `threshold` makes it binary at 50 percent and
 * `composite` places the Source over an opaque sRGB color. */
export type RenditionAlphaOperation =
  | { readonly kind: 'keep' }
  | { readonly kind: 'drop' }
  | { readonly kind: 'threshold' }
  | { readonly kind: 'composite'; readonly color: RenditionColor };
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
/** One deliverable Rendition. For exact Sources and generated GETs, `validator` identifies
 * the delivery revision, selected Source and actual bytes; HEAD omits values requiring generation. */
export interface Rendition {
  readonly sourceId: string;
  /** The stored Materialized rendition delivered or processed, absent for Source bytes. */
  readonly materializedId?: string;
  readonly validator?: string;
  readonly mimeType: string;
  readonly extension: string;
  readonly byteLength?: number;
  readonly facts?: RenditionProcessingFacts;
}
/** `knownValidators` lists validators the caller holds; `any` accepts every Rendition. */
export interface RenditionRead {
  readonly bytes: boolean;
  readonly knownValidators?: 'any' | readonly string[];
}
export type RenditionOutcome =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'output-limit-exceeded' }
  | { readonly kind: 'metadata-pending'; readonly retryAfterSeconds: number }
  | { readonly kind: 'source-uninspectable' }
  | { readonly kind: 'inspection-failed' }
  | { readonly kind: 'not-modified'; readonly rendition: Rendition }
  | {
      readonly kind: 'rendition';
      readonly rendition: Rendition;
      readonly body?: {
        readonly bytes: AsyncIterable<Uint8Array>;
        readonly close: () => Effect.Effect<void>;
      };
    };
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
/** One jointly qualified output combination of a Source, as published in capabilities. */
export interface QualifiedOutput {
  readonly format: RenditionFormat;
  readonly motion: RenditionMotion;
  readonly gamut: RenditionGamut;
  readonly depth: SourceDepth;
  readonly alpha: RenditionAlpha;
}
export interface RenditionQualification {
  readonly qualify: (input: RenditionQualificationInput) => QualifiedRenditionPath | undefined;
  readonly mayQualify: (input: RenditionPotentialInput) => boolean;
  /** Every distinct output the processor qualifies for a Source at its full frame; animated
   * output also needs the Source within the animation limits. */
  readonly outputs: (
    facts: SourceFacts,
    supplementary: SupplementaryFacts | null,
    limits: { readonly maxAnimationFrames: number; readonly maxAnimationPixels: number }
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
}
export type RenditionProcessingResult =
  | {
      readonly kind: 'processed';
      readonly facts: RenditionProcessingFacts;
      readonly bytes: AsyncIterable<Uint8Array>;
      readonly close: () => Effect.Effect<void>;
      readonly closed: Effect.Effect<void>;
    }
  | { readonly kind: 'output-limit-exceeded' };
export interface RenditionProcessorPort {
  readonly qualification: RenditionQualification;
  readonly process: (
    job: RenditionProcessingJob
  ) => Effect.Effect<RenditionProcessingResult, SourceFailure>;
}
export class RenditionProcessor extends Context.Service<
  RenditionProcessor,
  RenditionProcessorPort
>()('wallpaperdb.asset.sources.RenditionProcessor') {}
export type SourceOperation = 'add' | 'replace-one' | 'replace-set';
export interface CandidateIntent {
  readonly operation: SourceOperation;
  readonly expectedSourceSetRevision: string;
  readonly targetSourceId?: string;
  readonly context?: CommandContext;
}
export interface Candidate extends CandidateIntent {
  readonly candidateId: string;
  readonly sourceId: string;
  readonly idempotencyKey: string;
  status:
    | 'awaiting-bytes'
    | 'inspecting'
    | 'ready'
    | 'accepting'
    | 'accepted'
    | 'rejected'
    | 'cancelled';
  readonly expiresAt: string;
  readonly orphanExpiresAt: string;
  readonly temporaryExpiresAt?: string;
  readonly layout: 'asset-layout-1';
  digest?: string;
  facts?: SourceFacts;
  reason?: string;
  sourceSetRevision?: string;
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
}
export const isMaterializedId = (value: string) => /^[a-f0-9]{64}$/.test(value);
export type MaterializedRecordOutcome =
  | 'recorded'
  | 'replayed'
  | 'conflict'
  | 'unavailable'
  | 'invalid';
export interface AcceptedSource {
  readonly sourceId: string;
  readonly facts: SourceFacts;
  readonly layout: 'asset-layout-1';
}
/** Application-owned maximum candidate history page size. */
export const sourceCandidatePageSize = 32;
export interface SourceState {
  readonly asset: OwnedAsset;
  sourceSetRevision: string;
  deliveryRevision: string;
  defaultSourceId: string | null;
  initialAnalysisSourceId: string | null;
  sources: AcceptedSource[];
  /** Selected candidate window only, never the complete retained history. */
  candidates: Candidate[];
  candidatePage?: { readonly nextCursor?: string; readonly valid: boolean };
  /** Includes expired records until their durable status becomes terminal. */
  nonterminalCandidateCount: number;
  /** Read-only supplementary inspection snapshot hydrated when `includeInspections` is set. */
  inspections?: Readonly<Record<string, SourceInspection>>;
  /** Read-only stored inputs of active Sources, hydrated when `includeMaterialized` is set. */
  materialized?: readonly MaterializedRendition[];
}
export interface SourceConfirmation {
  readonly context: CommandContext;
  readonly id: string;
  readonly applicationId: string;
  readonly assetId: string;
  readonly assetType: string;
  readonly candidateId: string;
  readonly sourceId: string;
  readonly defaultSourceId: string;
  readonly sourceSetRevision: string;
  readonly deliveryRevision: string;
  readonly initialAnalysisSourceId: string;
}
export type SourceOutcome =
  | { readonly kind: 'candidate'; readonly candidate: Candidate }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'rejected'; readonly reason: string };
export type SourceChangeOutcome =
  | {
      readonly kind: 'changed';
      readonly sourceSetRevision: string;
      readonly deliveryRevision: string;
      readonly defaultSourceId: string;
    }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'rejected'; readonly reason: string };
/** Serializes one Asset. The pure callback receives a detached state and cannot
 * escape transaction resources. State, immutable Source metadata, cleanup deadlines,
 * initial analysis provenance and confirmation outbox commit together. Retirement records
 * evidence expiry once on the immutable Source row, without hydrating retirement history.
 * Active membership gates all Source and descendant eligibility; retained bytes confer none. A non-null
 * revision locks/compares the active configuration in that same transaction. A null returned
 * state leaves persisted state unchanged; a returned readProtection is still recorded. */
export interface SourceStorePort {
  readonly transact: <A>(
    assetId: string,
    revision: string | null,
    change: (state: SourceState | null) => {
      readonly state: SourceState | null;
      readonly result: A;
      readonly confirmation?: SourceConfirmation;
      readonly retirement?: {
        readonly sourceId: string;
        readonly evidenceExpiresAt: string;
      };
      readonly retirements?: readonly {
        readonly sourceId: string;
        readonly evidenceExpiresAt: string;
      }[];
      readonly readProtection?: {
        readonly readId: string;
        readonly sourceId: string;
        readonly expiresAt: string;
      };
      readonly cleanupContext?: CommandContext;
    },
    selection?: {
      readonly candidateId?: string;
      readonly idempotencyKey?: string;
      readonly pendingAfter?: string;
      readonly pendingLimit?: number;
      readonly cursor?: string;
      readonly includeInspections?: boolean;
      readonly includeMaterialized?: boolean;
    }
  ) => Effect.Effect<A, SourceFailure>;
  readonly releaseRead: (readId: string) => Effect.Effect<void, SourceFailure>;
}
export class SourceStore extends Context.Service<SourceStore, SourceStorePort>()(
  'wallpaperdb.asset.sources.SourceStore'
) {}
/** Conditional immutable objects, verified by digest on replay including an ambiguous
 * successful write. Prepare copies to the reserved immutable Source identity before
 * membership. Read closes its underlying stream on interruption or explicit close. */
export interface SourceBytesPort {
  readonly put: (
    candidateId: string,
    bytes: Uint8Array,
    digest: string
  ) => Effect.Effect<void, SourceFailure>;
  readonly prepare: (
    candidateId: string,
    sourceId: string,
    assetId: string,
    facts: SourceFacts
  ) => Effect.Effect<void, SourceFailure>;
  readonly read: (
    sourceId: string,
    assetId: string,
    lifetimeMs?: number
  ) => Effect.Effect<
    {
      readonly bytes: AsyncIterable<Uint8Array>;
      readonly close: () => Effect.Effect<void>;
      readonly closed: Effect.Effect<void>;
    },
    SourceFailure
  >;
}
export class SourceBytes extends Context.Service<SourceBytes, SourceBytesPort>()(
  'wallpaperdb.asset.sources.SourceBytes'
) {}
export interface MaterializedRecordsPort {
  readonly record: (
    assetId: string,
    rendition: MaterializedRendition
  ) => Effect.Effect<MaterializedRecordOutcome, SourceFailure>;
}
export class MaterializedRecords extends Context.Service<
  MaterializedRecords,
  MaterializedRecordsPort
>()('wallpaperdb.asset.sources.MaterializedRecords') {}
export interface MaterializedBytesPort {
  readonly put: (
    assetId: string,
    materializedId: string,
    bytes: Uint8Array,
    digest: string
  ) => Effect.Effect<void, SourceFailure>;
  readonly read: (
    assetId: string,
    materialized: MaterializedRendition,
    lifetimeMs?: number
  ) => Effect.Effect<
    {
      readonly bytes: AsyncIterable<Uint8Array>;
      readonly close: () => Effect.Effect<void>;
      readonly closed: Effect.Effect<void>;
    },
    SourceFailure
  >;
}
export class MaterializedBytes extends Context.Service<MaterializedBytes, MaterializedBytesPort>()(
  'wallpaperdb.asset.sources.MaterializedBytes'
) {}
export interface MandatoryInspectionPort {
  readonly inspect: (
    candidateId: string,
    policy: SourcePolicy
  ) => Effect.Effect<
    | { readonly kind: 'verified'; readonly facts: SourceFacts }
    | { readonly kind: 'rejected'; readonly reason: string },
    SourceFailure
  >;
}
export class MandatoryInspection extends Context.Service<
  MandatoryInspection,
  MandatoryInspectionPort
>()('wallpaperdb.asset.sources.MandatoryInspection') {}
/** A driving stream owns cancellation of a blocked next() and its transport resources. */
export interface SourceUpload extends AsyncIterable<Uint8Array> {
  readonly cancel: () => void;
}
export interface SourcesPort {
  /** Public delivery: current lifecycle and membership precede validators and byte reads.
   * It shares the Asset's Source transaction lock with owner commands, so concurrent public
   * reads of one Asset serialize briefly; it writes only the read reservation for byte reads. */
  readonly deliver: (
    assetId: string,
    request: RenditionRequest,
    read: RenditionRead
  ) => Effect.Effect<RenditionOutcome, SourceFailure>;
  readonly selectDefault: (
    owner: Owner,
    assetId: string,
    sourceId: string,
    expectedSourceSetRevision: string
  ) => Effect.Effect<SourceChangeOutcome, SourceFailure>;
  readonly withdraw: (
    owner: Owner,
    assetId: string,
    sourceId: string,
    expectedSourceSetRevision: string,
    context?: CommandContext
  ) => Effect.Effect<SourceChangeOutcome, SourceFailure>;
  readonly policy: (
    owner: Owner,
    type: string
  ) => Effect.Effect<
    | { readonly kind: 'policy'; readonly policy: SourcePolicy; readonly revision: string }
    | { readonly kind: 'unavailable' }
  >;
  readonly list: (
    owner: Owner,
    assetId: string,
    candidateCursor?: string
  ) => Effect.Effect<
    | {
        readonly kind: 'found';
        readonly asset: {
          readonly assetId: string;
          readonly assetType: string;
          readonly sources: readonly AcceptedSource[];
          readonly candidates: readonly Candidate[];
          readonly hasPendingCandidates: boolean;
          readonly nextCandidateCursor?: string;
          readonly defaultSourceId: string | null;
          readonly sourceSetRevision: string;
          readonly deliveryRevision: string;
        };
      }
    | { readonly kind: 'unavailable' },
    SourceFailure
  >;
  readonly create: (
    owner: Owner,
    assetId: string,
    input: CandidateIntent & { readonly idempotencyKey: string }
  ) => Effect.Effect<SourceOutcome, SourceFailure>;
  readonly status: (
    owner: Owner,
    assetId: string,
    candidateId: string
  ) => Effect.Effect<SourceOutcome, SourceFailure>;
  readonly cancel: (
    owner: Owner,
    assetId: string,
    candidateId: string,
    context?: CommandContext
  ) => Effect.Effect<SourceOutcome, SourceFailure>;
  readonly upload: (
    owner: Owner,
    assetId: string,
    candidateId: string,
    bytes: SourceUpload,
    context?: CommandContext
  ) => Effect.Effect<SourceOutcome, SourceFailure>;
  readonly accept: (
    owner: Owner,
    assetId: string,
    candidateId: string,
    intent: CandidateIntent
  ) => Effect.Effect<SourceOutcome, SourceFailure>;
  readonly original: (
    owner: Owner,
    assetId: string,
    sourceId: string
  ) => Effect.Effect<
    | {
        readonly kind: 'original';
        readonly facts: SourceFacts;
        readonly bytes: AsyncIterable<Uint8Array>;
        readonly close: () => Effect.Effect<void>;
      }
    | { readonly kind: 'unavailable' },
    SourceFailure
  >;
}
export class Sources extends Context.Service<Sources, SourcesPort>()(
  'wallpaperdb.asset.sources.Sources'
) {}
export interface SourcePublication {
  readonly confirmation: SourceConfirmation;
  readonly id: string;
  readonly leaseId: string;
  readonly occurredAt: string;
  readonly attempts: number;
}
/** Retries share one quarantine occurrence. Deliberate recovery starts another. */
export interface SourceConfirmationAlert extends SourceConfirmation {
  readonly quarantineId: string;
}
export interface SourceAcceptanceOutboxPort {
  readonly claim: (limit: number) => Effect.Effect<readonly SourcePublication[], SourceFailure>;
  readonly published: (publication: SourcePublication) => Effect.Effect<void, SourceFailure>;
  readonly failed: (publication: SourcePublication) => Effect.Effect<void, SourceFailure>;
  readonly pendingAlerts: () => Effect.Effect<readonly SourceConfirmationAlert[], SourceFailure>;
  readonly alerted: (alert: SourceConfirmationAlert) => Effect.Effect<void, SourceFailure>;
  readonly recover: (id: string) => Effect.Effect<boolean, SourceFailure>;
}
export class SourceAcceptanceOutbox extends Context.Service<
  SourceAcceptanceOutbox,
  SourceAcceptanceOutboxPort
>()('wallpaperdb.asset.sources.SourceAcceptanceOutbox') {}
