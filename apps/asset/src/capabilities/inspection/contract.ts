import { Context, Data, type Effect } from 'effect';
import type { CommandContext } from '../lifecycle/index.js';
import type { SourceFacts } from '../sources/index.js';

export class InspectionFailure extends Data.TaggedError('InspectionFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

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
export type InspectionOutcome =
  | { readonly kind: 'inspected'; readonly facts: SupplementaryFacts }
  /** The bytes are deterministically unreadable or unsupported by supplementary inspection. */
  | { readonly kind: 'uninspectable' };
/** `facts` are the latest usable facts. Reinspection retains them until explicitly invalidated. */
export interface SourceInspection {
  readonly status: 'pending' | 'inspected' | 'uninspectable' | 'failed';
  /** Earliest time a pending inspection can finish or retry. */
  readonly retryAt?: string;
  readonly facts: SupplementaryFacts | null;
}
export interface InspectedAsset {
  readonly assetId: string;
  readonly deliveryRevision: string;
  readonly defaultSourceId: string | null;
  readonly sources: readonly {
    readonly sourceId: string;
    readonly facts: SourceFacts;
    readonly inspection: SourceInspection;
  }[];
}
export interface InspectionWork {
  readonly id: string;
  readonly assetId: string;
  readonly sourceId: string;
  readonly facts: SourceFacts;
  readonly leaseId: string;
  readonly attempts: number;
  readonly context?: CommandContext;
}
export interface InspectionAlert {
  readonly id: string;
  readonly assetId: string;
  readonly sourceId: string;
  readonly applicationId: string;
  readonly notificationId: string;
  readonly context?: CommandContext;
}
/** Acceptance records a pending inspection atomically with Source membership. Claims are
 * bounded, leased and recover after restart; only active Sources of live Assets are
 * claimed. Completion compares the exact lease and current membership under the Asset
 * serialization boundary: changed facts for an active Source advance its delivery
 * revision, while late results for withdrawn Sources or deleted Assets are discarded.
 * Exhausted technical failures quarantine until deliberate recovery. `describe` is
 * byte-free and returns null for unknown, deleted or unavailable Assets. */
export interface InspectionStorePort {
  readonly describe: (assetId: string) => Effect.Effect<InspectedAsset | null, InspectionFailure>;
  readonly claim: (limit: number) => Effect.Effect<readonly InspectionWork[], InspectionFailure>;
  readonly completed: (
    work: InspectionWork,
    outcome: InspectionOutcome
  ) => Effect.Effect<void, InspectionFailure>;
  readonly failed: (work: InspectionWork) => Effect.Effect<void, InspectionFailure>;
  readonly pendingAlerts: () => Effect.Effect<readonly InspectionAlert[], InspectionFailure>;
  readonly alerted: (alert: InspectionAlert) => Effect.Effect<void, InspectionFailure>;
  /** Restarts inspection of an active Source that is not already pending. Prior facts stay
   * usable unless `invalidate` explicitly discards them. */
  readonly recover: (
    sourceId: string,
    options?: { readonly invalidate?: boolean }
  ) => Effect.Effect<boolean, InspectionFailure>;
}
export class InspectionStore extends Context.Service<InspectionStore, InspectionStorePort>()(
  'asset/inspection/Store'
) {}
/** Reads only the immutable Source bytes. Interruption stops and reaps native work. */
export interface SupplementaryInspectorPort {
  readonly inspect: (work: InspectionWork) => Effect.Effect<InspectionOutcome, InspectionFailure>;
}
export class SupplementaryInspector extends Context.Service<
  SupplementaryInspector,
  SupplementaryInspectorPort
>()('asset/inspection/Inspector') {}

export type CapabilityFormat = 'jpg' | 'png' | 'webp' | 'avif' | 'gif';
/** The #458 capability snapshot, also the successful capabilities read. */
export interface CapabilitySnapshot {
  readonly assetId: string;
  readonly revision: string;
  readonly terminal: boolean;
  readonly nativeCoverage: readonly { readonly width: number; readonly height: number }[];
  readonly limits: readonly {
    readonly maxWidth: number;
    readonly maxHeight: number;
    readonly maxPixels: number;
    readonly fits: readonly ('inside' | 'contain' | 'cover' | 'fill')[];
  }[];
  readonly capabilities: readonly {
    readonly kind: 'qualified' | 'original-only';
    readonly format: CapabilityFormat;
    readonly motion: 'static' | 'animated' | null;
    readonly range: SupplementaryFacts['range'];
    readonly gamut: SupplementaryFacts['gamut'];
    readonly depth: SourceDepth | null;
    readonly alpha: SupplementaryFacts['alpha'];
    readonly coverage: readonly {
      readonly nativeIndex: number;
      readonly limitsIndex: number | null;
    }[];
  }[];
}
export interface DefaultMetadata {
  readonly assetId: string;
  readonly revision: string;
  readonly readiness: 'ready' | 'original-only';
  readonly width: number;
  readonly height: number;
  readonly format: CapabilityFormat;
  readonly motion: 'static' | 'animated';
  readonly range: SupplementaryFacts['range'];
  readonly gamut: SupplementaryFacts['gamut'];
  readonly depth: SourceDepth | null;
  readonly alpha: SupplementaryFacts['alpha'];
  readonly capabilities: CapabilitySnapshot;
}
export type MetadataOutcome =
  | { readonly kind: 'metadata'; readonly metadata: DefaultMetadata }
  | { readonly kind: 'pending'; readonly retryAfterSeconds: number }
  | { readonly kind: 'uninspectable' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'unavailable' };
export type CapabilitiesOutcome =
  | { readonly kind: 'capabilities'; readonly snapshot: CapabilitySnapshot }
  | { readonly kind: 'unavailable' };
/** Byte-free reads never start, restart or wait for inspection. */
export interface InspectionPort {
  readonly metadata: (assetId: string) => Effect.Effect<MetadataOutcome, InspectionFailure>;
  readonly capabilities: (assetId: string) => Effect.Effect<CapabilitiesOutcome, InspectionFailure>;
  /** Inspects at most `limit` claimed Sources. Technical failures remain durably retryable. */
  readonly run: (
    limit: number
  ) => Effect.Effect<{ readonly completed: number; readonly failed: number }, InspectionFailure>;
}
export class Inspection extends Context.Service<Inspection, InspectionPort>()(
  'asset/inspection/Inspection'
) {}
