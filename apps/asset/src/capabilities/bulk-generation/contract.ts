import { Context, Data, type Effect } from 'effect';
import type { MaterializationFailureReason, TargetOutcome } from '../materialization/index.js';
import type { RunState } from './contract/run-states.js';

export * from './contract/run-states.js';

export class BulkGenerationFailure extends Data.TaggedError('BulkGenerationFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export type PlanScope =
  | { readonly kind: 'asset-types'; readonly assetTypes: readonly string[] }
  | { readonly kind: 'asset-ids'; readonly assetIds: readonly string[] };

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

export interface TargetSummary {
  readonly assetType: string;
  readonly target: string;
  readonly configured: boolean;
  readonly applicable: number;
  readonly new: number;
  readonly unchanged: number;
  readonly retired: number;
}
export interface SummaryKey {
  readonly assetType: string;
  readonly target: string;
}

export interface PopulationAsset {
  readonly assetId: string;
  readonly assetType: string;
  readonly position: number;
  readonly quarantined: boolean;
  readonly outcomes: readonly {
    readonly target: string;
    readonly revision: string;
    readonly kind: TargetOutcome['kind'];
  }[];
}
export interface PlanningWork {
  readonly planId: string;
  readonly leaseId: string;
  readonly scope: PlanScope;
  readonly revision: string;
  readonly highWaterMark: number;
  readonly cursor: number;
}

export type PopulationCursor = Pick<PlanningWork, 'scope' | 'highWaterMark' | 'cursor'>;

export interface RunProgress {
  readonly assets: number;
  readonly dispatched: number;
  readonly skipped: number;
  readonly completed: number;
  readonly failed: number;
}
export interface Run {
  readonly runId: string;
  readonly planId: string;
  readonly revision: string;
  readonly scope: PlanScope;
  readonly highWaterMark: number;
  readonly state: RunState;
  readonly cursor: number;
  readonly progress: RunProgress;
  readonly createdAt: Date;
  readonly finishedAt?: Date;
}
export interface RunningFile {
  readonly assetId: string;
  readonly dispatchedAt: Date;
}
export type FileFailure =
  | {
      readonly kind: 'targets';
      readonly targets: readonly {
        readonly target: string;
        readonly reason: MaterializationFailureReason;
      }[];
    }
  | { readonly kind: 'exhausted' };
export interface FailedFile {
  readonly assetId: string;
  readonly failedAt: Date;
  readonly failure: FileFailure;
}
export interface RunWork extends PopulationCursor {
  readonly runId: string;
  readonly leaseId: string;
  readonly revision: string;
  readonly state: RunState;
  readonly running: number;
  readonly exhausted: boolean;
}
export interface FailureAlert {
  readonly runId: string;
  readonly assetId: string;
  readonly applicationId: string;
  readonly notificationId: string;
}

export type StartOutcome =
  | { readonly kind: 'started' | 'replayed' | 'already-started'; readonly run: Run }
  | { readonly kind: 'overlapping-run'; readonly runId: string }
  | {
      readonly kind:
        | 'plan-not-found'
        | 'plan-not-ready'
        | 'configuration-changed'
        | 'idempotency-conflict';
    };

export type ControlOutcome =
  | { readonly kind: 'changed' | 'unchanged' | 'replayed'; readonly run: Run }
  | {
      readonly kind: 'run-not-found' | 'run-finished' | 'needs-replan' | 'idempotency-conflict';
    };
interface ControlDraft {
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly request: string;
}

export type CreateOutcome =
  | { readonly kind: 'created' | 'replayed'; readonly plan: Plan }
  | { readonly kind: 'idempotency-conflict' | 'configuration-changed' };
type ReplayOutcome =
  | { readonly kind: 'replayed'; readonly plan: Plan }
  | { readonly kind: 'idempotency-conflict' };
interface ActivatedTargets {
  readonly revision: string;
  readonly targets: Readonly<Record<string, readonly string[]>>;
}

export interface BulkGenerationStorePort {
  readonly create: (draft: {
    readonly planId: string;
    readonly idempotencyKey: string;
    readonly request: string;
    readonly revision: string;
    readonly scope: PlanScope;
    readonly summaries: readonly TargetSummary[];
  }) => Effect.Effect<CreateOutcome, BulkGenerationFailure>;
  readonly replay: (
    idempotencyKey: string,
    request: string
  ) => Effect.Effect<ReplayOutcome | undefined, BulkGenerationFailure>;
  readonly active: () => Effect.Effect<ActivatedTargets | undefined, BulkGenerationFailure>;
  readonly read: (
    planId: string
  ) => Effect.Effect<
    { readonly plan: Plan; readonly activeRevision: string | null } | undefined,
    BulkGenerationFailure
  >;
  readonly summaries: (
    planId: string,
    after: SummaryKey | undefined,
    limit: number
  ) => Effect.Effect<readonly TargetSummary[], BulkGenerationFailure>;
  readonly claim: (
    revision: string
  ) => Effect.Effect<PlanningWork | undefined, BulkGenerationFailure>;
  readonly population: (
    work: PopulationCursor,
    limit: number
  ) => Effect.Effect<readonly PopulationAsset[], BulkGenerationFailure>;
  readonly record: (
    work: PlanningWork,
    page: {
      readonly cursor: number;
      readonly assets: number;
      readonly summaries: readonly TargetSummary[];
      readonly done: boolean;
    }
  ) => Effect.Effect<PlanningWork, BulkGenerationFailure>;
  readonly release: (work: PlanningWork) => Effect.Effect<void, BulkGenerationFailure>;
  /** Concurrent starts are serialized so overlap is decided before any claim. */
  readonly start: (draft: {
    readonly runId: string;
    readonly planId: string;
    readonly idempotencyKey: string;
    readonly request: string;
  }) => Effect.Effect<StartOutcome, BulkGenerationFailure>;
  readonly pause: (draft: ControlDraft) => Effect.Effect<ControlOutcome, BulkGenerationFailure>;
  readonly resume: (draft: ControlDraft) => Effect.Effect<ControlOutcome, BulkGenerationFailure>;
  readonly readRun: (
    runId: string,
    limit: number
  ) => Effect.Effect<
    | {
        readonly run: Run;
        readonly activeRevision: string | null;
        readonly running: readonly RunningFile[];
        readonly failures: readonly FailedFile[];
      }
    | undefined,
    BulkGenerationFailure
  >;
  readonly runOf: (planId: string) => Effect.Effect<string | undefined, BulkGenerationFailure>;
  readonly claimRun: (
    revision: string
  ) => Effect.Effect<RunWork | undefined, BulkGenerationFailure>;
  readonly settle: (
    work: RunWork
  ) => Effect.Effect<
    { readonly work: RunWork; readonly settled: number; readonly finished: boolean },
    BulkGenerationFailure
  >;
  readonly dispatch: (
    work: RunWork,
    page: {
      readonly cursor: number;
      readonly assetIds: readonly string[];
      readonly skipped: number;
      readonly done: boolean;
    }
  ) => Effect.Effect<{ readonly work: RunWork; readonly finished: boolean }, BulkGenerationFailure>;
  readonly releaseRun: (work: RunWork) => Effect.Effect<void, BulkGenerationFailure>;
  readonly pendingAlerts: (
    applicationIds: readonly string[]
  ) => Effect.Effect<
    { readonly alerts: readonly FailureAlert[]; readonly unroutable: number },
    BulkGenerationFailure
  >;
  readonly alerted: (alert: FailureAlert) => Effect.Effect<void, BulkGenerationFailure>;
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
      readonly runId?: string;
      readonly readiness: PlanReadiness;
      readonly activeRevision: string | null;
      readonly summaries: readonly TargetSummary[];
      readonly next?: SummaryKey;
    }
  | { readonly kind: 'unavailable' };
export interface ActiveConfiguration {
  readonly revision: string;
  readonly assetTypes: readonly { readonly assetType: string; readonly targets: number }[];
}

export const bulkGenerationPatterns = {
  identifier: /^[A-Za-z0-9_-]{1,128}$/,
  idempotencyKey: /^[\x21-\x7e]{1,128}$/,
} as const;
export const bulkGenerationLimits = {
  maxAssetTypes: 32,
  maxAssetIds: 500,
  maxSummaryPage: 100,
  defaultSummaryPage: 50,
  maxRunFiles: 20,
} as const;

export type StartRejection =
  | 'invalid-request'
  | 'plan-not-found'
  | 'plan-not-ready'
  | 'configuration-changed'
  | 'idempotency-conflict';
export type StartResult =
  | { readonly kind: 'started' | 'replayed' | 'already-started'; readonly run: Run }
  | { readonly kind: 'rejected'; readonly reason: StartRejection }
  | { readonly kind: 'overlapping-run'; readonly runId: string };
export type ControlRejection =
  | 'invalid-request'
  | 'run-not-found'
  | 'run-finished'
  | 'needs-replan'
  | 'idempotency-conflict';
export type ControlResult =
  | { readonly kind: 'changed' | 'unchanged' | 'replayed'; readonly run: Run }
  | { readonly kind: 'rejected'; readonly reason: ControlRejection };
export type RunOutcome =
  | {
      readonly kind: 'run';
      readonly run: Run;
      readonly activeRevision: string | null;
      readonly running: readonly RunningFile[];
      readonly failures: readonly FailedFile[];
    }
  | { readonly kind: 'unavailable' };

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
  readonly inspect: (
    planId: string,
    page: { readonly after?: SummaryKey; readonly limit?: number }
  ) => Effect.Effect<InspectOutcome, BulkGenerationFailure>;
  readonly advance: () => Effect.Effect<{ readonly progressed: boolean }, BulkGenerationFailure>;
  readonly start: (request: {
    readonly idempotencyKey: string;
    readonly planId: string;
  }) => Effect.Effect<StartResult, BulkGenerationFailure>;
  readonly pause: (request: {
    readonly idempotencyKey: string;
    readonly runId: string;
  }) => Effect.Effect<ControlResult, BulkGenerationFailure>;
  readonly resume: (request: {
    readonly idempotencyKey: string;
    readonly runId: string;
  }) => Effect.Effect<ControlResult, BulkGenerationFailure>;
  readonly run: (runId: string) => Effect.Effect<RunOutcome, BulkGenerationFailure>;
  readonly execute: () => Effect.Effect<{ readonly progressed: boolean }, BulkGenerationFailure>;
}
export class BulkGeneration extends Context.Service<BulkGeneration, BulkGenerationPort>()(
  'wallpaperdb.asset.bulk-generation.BulkGeneration'
) {}
