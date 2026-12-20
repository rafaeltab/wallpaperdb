import { Context, Data, type Effect } from 'effect';
import type { TargetOutcome } from '../materialization/index.js';

export class BulkGenerationFailure extends Data.TaggedError('BulkGenerationFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** Which Assets a plan covers: every Asset of the named types, or the named Assets. */
export type PlanScope =
  | { readonly kind: 'asset-types'; readonly assetTypes: readonly string[] }
  | { readonly kind: 'asset-ids'; readonly assetIds: readonly string[] };

/** A durable bulk generation plan. It binds the materialization revision and the population
 * high-water mark it was planned under; Assets created after the mark are not in its population.
 * `assets` counts the population summarized so far. */
export interface Plan {
  readonly planId: string;
  readonly revision: string;
  readonly scope: PlanScope;
  readonly highWaterMark: number;
  readonly state: 'planning' | 'planned';
  readonly assets: number;
  readonly createdAt: Date;
  readonly plannedAt?: Date;
}
/** `stale` means the active materialization revision is no longer the plan's revision. */
export type PlanReadiness = 'planning' | 'ready' | 'stale';

/** How one target applies to the plan's population. An Asset of the target's type is applicable
 * unless it settled the target as inapplicable or unqualified under the plan's revision. Each
 * applicable Asset is either `unchanged`, already settled under that revision, or `new` work for
 * it. `retired` counts Assets with a settled outcome for a target their type no longer configures. */
export interface TargetSummary {
  readonly assetType: string;
  readonly target: string;
  readonly configured: boolean;
  readonly applicable: number;
  readonly new: number;
  readonly unchanged: number;
  readonly retired: number;
}
/** The order of target summaries within a plan. */
export interface SummaryKey {
  readonly assetType: string;
  readonly target: string;
}

/** One Asset of a plan's population and its settled target outcomes. */
export interface PopulationAsset {
  readonly assetId: string;
  readonly assetType: string;
  readonly position: number;
  readonly outcomes: readonly {
    readonly target: string;
    readonly revision: string;
    readonly kind: TargetOutcome['kind'];
  }[];
}
/** A leased planning pass over one plan. `cursor` is the last summarized population position. */
export interface PlanningWork {
  readonly planId: string;
  readonly leaseId: string;
  readonly scope: PlanScope;
  readonly revision: string;
  readonly highWaterMark: number;
  readonly cursor: number;
}

export type CreateOutcome =
  | { readonly kind: 'created' | 'replayed'; readonly plan: Plan }
  | { readonly kind: 'idempotency-conflict' | 'configuration-changed' };
type ReplayOutcome =
  | { readonly kind: 'replayed'; readonly plan: Plan }
  | { readonly kind: 'idempotency-conflict' };
/** The activated materialization revision and its target identities per Asset type. */
interface ActivatedTargets {
  readonly revision: string;
  readonly targets: Readonly<Record<string, readonly string[]>>;
}

/** Plans are created with their idempotency record and initial summaries atomically. The store
 * assigns the population high-water mark. Population pages are read after the leased cursor in
 * position order, never past the high-water mark, and exclude deleted Assets. Recording a page
 * adds its summaries and advances the cursor together, under the exact lease. */
export interface BulkGenerationStorePort {
  /** Replays an equal request under the same idempotency key, and rejects a different one. A
   * new plan is refused when the active materialization revision is not the plan's revision. */
  readonly create: (draft: {
    readonly planId: string;
    readonly idempotencyKey: string;
    readonly request: string;
    readonly revision: string;
    readonly scope: PlanScope;
    readonly summaries: readonly TargetSummary[];
  }) => Effect.Effect<CreateOutcome, BulkGenerationFailure>;
  /** The plan recorded under an idempotency key for an equal request, a conflict for a different
   * one, or nothing when the key is unused. */
  readonly replay: (
    idempotencyKey: string,
    request: string
  ) => Effect.Effect<ReplayOutcome | undefined, BulkGenerationFailure>;
  /** The activated configuration, shared by every replica; nothing before the first activation. */
  readonly active: () => Effect.Effect<ActivatedTargets | undefined, BulkGenerationFailure>;
  /** The plan, and the currently active materialization revision. */
  readonly read: (
    planId: string
  ) => Effect.Effect<
    { readonly plan: Plan; readonly activeRevision: string | null } | undefined,
    BulkGenerationFailure
  >;
  /** Up to `limit` summaries ordered by asset type and target, after `after` when given. */
  readonly summaries: (
    planId: string,
    after: SummaryKey | undefined,
    limit: number
  ) => Effect.Effect<readonly TargetSummary[], BulkGenerationFailure>;
  /** Leases one plan still planning under `revision`, only while that revision is active. */
  readonly claim: (
    revision: string
  ) => Effect.Effect<PlanningWork | undefined, BulkGenerationFailure>;
  readonly population: (
    work: PlanningWork,
    limit: number
  ) => Effect.Effect<readonly PopulationAsset[], BulkGenerationFailure>;
  /** Adds the page's summaries, advances the cursor and renews the lease, or finishes planning
   * when `done`. Fails when the lease was lost. */
  readonly record: (
    work: PlanningWork,
    page: {
      readonly cursor: number;
      readonly assets: number;
      readonly summaries: readonly TargetSummary[];
      readonly done: boolean;
    }
  ) => Effect.Effect<PlanningWork, BulkGenerationFailure>;
  /** Makes an unfinished plan claimable again at once. A lost lease is a no-op. */
  readonly release: (work: PlanningWork) => Effect.Effect<void, BulkGenerationFailure>;
}
export class BulkGenerationStore extends Context.Service<
  BulkGenerationStore,
  BulkGenerationStorePort
>()('wallpaperdb.asset.bulk-generation.BulkGenerationStore') {}

export type PlanRejection =
  | 'invalid-request'
  | 'unknown-asset-type'
  | 'idempotency-conflict'
  | 'configuration-changed';
export type PlanOutcome =
  | { readonly kind: 'created' | 'replayed'; readonly plan: Plan }
  | { readonly kind: 'rejected'; readonly reason: PlanRejection };
export type InspectOutcome =
  | {
      readonly kind: 'plan';
      readonly plan: Plan;
      readonly readiness: PlanReadiness;
      readonly activeRevision: string | null;
      readonly summaries: readonly TargetSummary[];
      readonly next?: SummaryKey;
    }
  | { readonly kind: 'unavailable' };
/** The activated materialization revision and how many targets each Asset type configures. */
export interface ActiveConfiguration {
  readonly revision: string;
  readonly assetTypes: readonly { readonly assetType: string; readonly targets: number }[];
}

/** Accepted Asset type and Asset ID text, and idempotency key text. */
export const bulkGenerationPatterns = {
  identifier: /^[A-Za-z0-9_-]{1,128}$/,
  idempotencyKey: /^[\x21-\x7e]{1,128}$/,
} as const;
export const bulkGenerationLimits = {
  maxAssetTypes: 32,
  maxAssetIds: 500,
  maxSummaryPage: 100,
  defaultSummaryPage: 50,
} as const;

export interface BulkGenerationPort {
  /** Read from the activated configuration, not this replica's, which may be about to retire. */
  readonly configuration: () => Effect.Effect<
    ActiveConfiguration | undefined,
    BulkGenerationFailure
  >;
  readonly plan: (request: {
    readonly idempotencyKey: string;
    readonly scope: PlanScope;
  }) => Effect.Effect<PlanOutcome, BulkGenerationFailure>;
  /** A plan and one bounded page of its target summaries. `limit` is clamped to the maximum. */
  readonly inspect: (
    planId: string,
    page: { readonly after?: SummaryKey; readonly limit?: number }
  ) => Effect.Effect<InspectOutcome, BulkGenerationFailure>;
  /** Summarizes bounded population pages of at most one claimed plan. */
  readonly advance: () => Effect.Effect<{ readonly progressed: boolean }, BulkGenerationFailure>;
}
export class BulkGeneration extends Context.Service<BulkGeneration, BulkGenerationPort>()(
  'wallpaperdb.asset.bulk-generation.BulkGeneration'
) {}
