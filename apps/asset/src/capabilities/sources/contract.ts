import { Context, type Effect, type Scope } from 'effect';
import type { OwnedAsset, Owner, CommandContext } from '../lifecycle/index.js';
import type { MaterializedRecordOutcome } from './contract/materialized.js';
import type {
  Candidate,
  CandidateIntent,
  CandidatePart,
  PictureCropRegion,
  SourceFacts,
} from './contract/candidates.js';
import type { SourceFailure } from './contract/failure.js';
import type { SourceConfirmation } from './contract/outbox.js';
import type { AcceptedAnalysisInput } from './contract/analysis-input.js';
export * from './contract/materialized.js';
export * from './contract/candidates.js';
export * from './contract/characteristics.js';
export * from './contract/failure.js';
export * from './contract/outbox.js';
export * from './contract/analysis-input.js';
import type { AnimationLimits, DescribedPolicy, SourcePolicy } from './contract/limits.js';
export * from './contract/limits.js';
import type { RenditionRead, RenditionRequest } from './contract/rendition-request.js';
export * from './contract/rendition-request.js';
import type {
  AcceptedSource,
  MaterializedRendition,
  RenditionProcessingFacts,
  RenditionProcessingJob,
  RenditionQualification,
  SupplementaryFacts,
} from './contract/processing-support.js';
export * from './contract/processing-support.js';
/** `facts` are the latest usable facts. Reinspection keeps them until invalidated. */
export interface SourceInspection {
  readonly status: 'pending' | 'inspected' | 'uninspectable' | 'failed';
  /** Earliest time, in epoch milliseconds, a pending inspection can finish or retry. */
  readonly retryAt?: number;
  readonly facts: SupplementaryFacts | null;
}
/** One deliverable Rendition. `validator` identifies the delivery revision, selected Source and
 * actual bytes, and for generated output also how they are made; HEAD omits
 * values requiring generation. */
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
/** A processing job before its read deadline is known. */
export type PlannedRenditionJob = Omit<RenditionProcessingJob, 'readExpiresAt'>;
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
  /** Identifies a job and what runs it: equal keys mean equal bytes in any process. Absent when
   * the output may differ between runs. */
  readonly outputKey: (job: PlannedRenditionJob) => string | undefined;
  readonly qualification: RenditionQualification;
  readonly process: (
    job: RenditionProcessingJob
  ) => Effect.Effect<RenditionProcessingResult, SourceFailure>;
  /** Processes the stored outputs of one Asset one at a time. They may share a native process and
   * a Source read, which end with the scope and never serve another Asset. */
  readonly forAsset: (
    assetId: string
    // biome-ignore lint/plugin/noPortEffectRequirements: caller-managed Scope.Scope resource lifecycle, not an injected service
  ) => Effect.Effect<RenditionProcessorPort['process'], never, Scope.Scope>;
}
export class RenditionProcessor extends Context.Service<
  RenditionProcessor,
  RenditionProcessorPort
>()('wallpaperdb.asset.sources.RenditionProcessor') {}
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
      readonly analysisInput?: AcceptedAnalysisInput;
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
    digest: string,
    part?: CandidatePart
  ) => Effect.Effect<void, SourceFailure>;
  readonly readCandidate: (candidateId: string) => Effect.Effect<Read, SourceFailure>;
  readonly prepare: (
    candidateId: string,
    sourceId: string,
    assetId: string,
    facts: SourceFacts,
    part?: CandidatePart
  ) => Effect.Effect<void, SourceFailure>;
  readonly read: (
    sourceId: string,
    assetId: string,
    lifetimeMs?: number
  ) => Effect.Effect<Read, SourceFailure>;
}
export class SourceBytes extends Context.Service<SourceBytes, SourceBytesPort>()(
  'wallpaperdb.asset.sources.SourceBytes'
) {}
interface Read {
  readonly bytes: AsyncIterable<Uint8Array>;
  readonly close: () => Effect.Effect<void>;
  readonly closed: Effect.Effect<void>;
}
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
  /** Replaces the output with an empty fence that no later put can overwrite. */
  readonly reclaim: (assetId: string, materializedId: string) => Effect.Effect<void, SourceFailure>;
  readonly read: (
    assetId: string,
    materialized: MaterializedRendition,
    lifetimeMs?: number
  ) => Effect.Effect<Read, SourceFailure>;
}
export class MaterializedBytes extends Context.Service<MaterializedBytes, MaterializedBytesPort>()(
  'wallpaperdb.asset.sources.MaterializedBytes'
) {}
export interface MandatoryInspectionPort {
  readonly inspect: (
    candidateId: string,
    policy: SourcePolicy,
    options?: { readonly animationLimits?: AnimationLimits }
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
type ChangeSource = (
  owner: Owner,
  assetId: string,
  sourceId: string,
  expectedSourceSetRevision: string,
  context?: CommandContext
) => Effect.Effect<SourceChangeOutcome, SourceFailure>;
export interface SourcesPort {
  /** Public delivery: current lifecycle and membership precede validators and byte reads.
   * It shares the Asset's Source transaction lock with owner commands, so concurrent public
   * reads of one Asset serialize briefly; it writes only the read reservation for byte reads. */
  readonly deliver: (
    assetId: string,
    request: RenditionRequest,
    read: RenditionRead
  ) => Effect.Effect<RenditionOutcome, SourceFailure>;
  readonly selectDefault: ChangeSource;
  readonly withdraw: ChangeSource;
  readonly policy: (
    owner: Owner,
    type: string
  ) => Effect.Effect<DescribedPolicy | { readonly kind: 'unavailable' }>;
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
  /** Uploads a private picture for Asset to crop before it can become a Source. */
  readonly uploadTemporary: (
    owner: Owner,
    assetId: string,
    candidateId: string,
    bytes: SourceUpload,
    context?: CommandContext
  ) => Effect.Effect<SourceOutcome, SourceFailure>;
  /** A candidate takes one region. Repeating that region continues its crop; another region
   * needs another candidate. */
  readonly crop: (
    owner: Owner,
    assetId: string,
    candidateId: string,
    region: PictureCropRegion,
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
