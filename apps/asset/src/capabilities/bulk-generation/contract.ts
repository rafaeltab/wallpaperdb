import { Context, Data, type Effect } from 'effect';
import type { MaterializationFailureReason, TargetOutcome } from '../materialization/index.js';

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

/** One Asset of a plan's population and its settled target outcomes. `quarantined` means its
 * per-Asset generation is exhausted and waits for deliberate recovery, whatever it settled. */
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
/** A leased planning pass over one plan. `cursor` is the last summarized population position. */
export interface PlanningWork {
  readonly planId: string;
  readonly leaseId: string;
  readonly scope: PlanScope;
  readonly revision: string;
  readonly highWaterMark: number;
  readonly cursor: number;
}

/** Where a pass over a plan's population stands: Assets after `cursor`, up to the mark. */
export type PopulationCursor = Pick<PlanningWork, 'scope' | 'highWaterMark' | 'cursor'>;

/** A run executes one ready plan. It is `planned` until it dispatches its first page, and
 * finishes `completed-with-failures` when any file failed terminally. A paused run dispatches
 * nothing: it is `pausing` until its running files finish, then `paused`. Activating another
 * materialization revision moves an unfinished run to `needs-replan` for good; it dispatches
 * nothing more, and a new plan and start replace it. */
export type RunState =
  | 'planned'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'needs-replan'
  | 'completed'
  | 'completed-with-failures';
/** Bounded progress totals. `skipped` Assets needed no generation under the run's revision;
 * every dispatched file is running until it completes or fails. */
export interface RunProgress {
  readonly assets: number;
  readonly dispatched: number;
  readonly skipped: number;
  readonly completed: number;
  readonly failed: number;
}
/** A durable run of one plan, bound to the plan's revision, scope and high-water mark. `cursor`
 * is the last population position the run dispatched or skipped. */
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
/** One Asset of a run whose per-Asset generation has not finished. */
export interface RunningFile {
  readonly assetId: string;
  readonly dispatchedAt: Date;
}
/** Why a file failed: the targets it settled as failed, or `exhausted` retries without them. */
export type FileFailure =
  | {
      readonly kind: 'targets';
      readonly targets: readonly {
        readonly target: string;
        readonly reason: MaterializationFailureReason;
      }[];
    }
  | { readonly kind: 'exhausted' };
/** A quarantined file of a run. It stays failed until a new plan covers it. */
export interface FailedFile {
  readonly assetId: string;
  readonly failedAt: Date;
  readonly failure: FileFailure;
}
/** A leased pass over one unfinished run. `running` counts its dispatched, unfinished files;
 * `exhausted` means every population page was dispatched. Only a `planned` or `running` run
 * dispatches; the others only settle their running files. */
export interface RunWork extends PopulationCursor {
  readonly runId: string;
  readonly leaseId: string;
  readonly revision: string;
  readonly state: RunState;
  readonly running: number;
  readonly exhausted: boolean;
}
/** An unnotified failed file, routed through the Asset's Creating application. */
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

/** What pausing or resuming did: `changed` moved the run, `unchanged` found it already paused
 * (pausing or paused) or already resumed (planned or running), `replayed` repeats an equal
 * request and shows the run as it is now. */
export type ControlOutcome =
  | { readonly kind: 'changed' | 'unchanged' | 'replayed'; readonly run: Run }
  | {
      readonly kind: 'run-not-found' | 'run-finished' | 'needs-replan' | 'idempotency-conflict';
    };
/** A pause or resume request with its idempotency record. */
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
    work: PopulationCursor,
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

  /** Starts the plan once, with its idempotency record, atomically. An equal request under the
   * same key replays; a different one conflicts. A started plan returns its run. Only a planned
   * plan whose revision is active starts, and never while an unfinished run's scope shares an
   * Asset with it: concurrent starts are serialized, so overlap is decided before any claim. */
  readonly start: (draft: {
    readonly runId: string;
    readonly planId: string;
    readonly idempotencyKey: string;
    readonly request: string;
  }) => Effect.Effect<StartOutcome, BulkGenerationFailure>;
  /** Pauses a planned or running run with its idempotency record, atomically. It dispatches
   * nothing more and is `pausing` while files run, otherwise `paused`. An equal request under
   * the same key replays; a different one conflicts. */
  readonly pause: (draft: ControlDraft) => Effect.Effect<ControlOutcome, BulkGenerationFailure>;
  /** Resumes a pausing or paused run from its durable cursor, like `pause`. A run that needs
   * a replan never resumes. */
  readonly resume: (draft: ControlDraft) => Effect.Effect<ControlOutcome, BulkGenerationFailure>;
  /** The run with at most `limit` running and `limit` failed files, oldest first. */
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
  /** The run of the plan, when it was started. */
  readonly runOf: (planId: string) => Effect.Effect<string | undefined, BulkGenerationFailure>;
  /** Leases one run of `revision` that is planned, running or pausing, or one needing a replan
   * whose files still run, only while that revision is active. */
  readonly claimRun: (
    revision: string
  ) => Effect.Effect<RunWork | undefined, BulkGenerationFailure>;
  /** Settles each running file whose per-Asset generation finished every schedule since the run
   * dispatched it: completed, or failed with its failed targets when it quarantined. Once
   * nothing runs, finishes an exhausted dispatching run, pauses a pausing one, and releases one needing a
   * replan; `finished` then means the run needs no further pass. Returns the renewed work and
   * how many files settled. Fails when the lease was lost. */
  readonly settle: (
    work: RunWork
  ) => Effect.Effect<
    { readonly work: RunWork; readonly settled: number; readonly finished: boolean },
    BulkGenerationFailure
  >;
  /** Schedules per-Asset generation of the page's Assets that still exist, records them as
   * running files, counts the rest of the page as skipped and advances the cursor, together and
   * only from the leased cursor. A file is dispatched at most once per run. `done` marks the run
   * exhausted, and finishes it when nothing runs. A run paused or needing a replan since it was
   * claimed dispatches nothing: it is released as `finished`. Fails when the lease or cursor
   * moved. */
  readonly dispatch: (
    work: RunWork,
    page: {
      readonly cursor: number;
      readonly assetIds: readonly string[];
      readonly skipped: number;
      readonly done: boolean;
    }
  ) => Effect.Effect<{ readonly work: RunWork; readonly finished: boolean }, BulkGenerationFailure>;
  /** Makes an unfinished run claimable again at once. A lost lease is a no-op. */
  readonly releaseRun: (work: RunWork) => Effect.Effect<void, BulkGenerationFailure>;
  /** Unnotified failed files for the given applications, oldest first. `unroutable` counts
   * those whose application is not among them. */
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
      /** The plan's run, once started. */
      readonly runId?: string;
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
  /** Running and failed files shown with a run. */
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
  /** A plan and one bounded page of its target summaries. `limit` is clamped to the maximum. */
  readonly inspect: (
    planId: string,
    page: { readonly after?: SummaryKey; readonly limit?: number }
  ) => Effect.Effect<InspectOutcome, BulkGenerationFailure>;
  /** Summarizes bounded population pages of at most one claimed plan. */
  readonly advance: () => Effect.Effect<{ readonly progressed: boolean }, BulkGenerationFailure>;
  /** Starts the exact plan. Starting it again returns the same run. */
  readonly start: (request: {
    readonly idempotencyKey: string;
    readonly planId: string;
  }) => Effect.Effect<StartResult, BulkGenerationFailure>;
  /** Stops the run dispatching; it is paused once its running files finished. Pausing again
   * changes nothing. */
  readonly pause: (request: {
    readonly idempotencyKey: string;
    readonly runId: string;
  }) => Effect.Effect<ControlResult, BulkGenerationFailure>;
  /** Continues a paused run from its durable progress, only under its own revision. */
  readonly resume: (request: {
    readonly idempotencyKey: string;
    readonly runId: string;
  }) => Effect.Effect<ControlResult, BulkGenerationFailure>;
  /** The run, its bounded totals, running work and failure summaries. Reading never retries. */
  readonly run: (runId: string) => Effect.Effect<RunOutcome, BulkGenerationFailure>;
  /** Settles finished files of at most one claimed run and dispatches bounded population pages
   * while fewer than the window's files run. */
  readonly execute: () => Effect.Effect<{ readonly progressed: boolean }, BulkGenerationFailure>;
}
export class BulkGeneration extends Context.Service<BulkGeneration, BulkGenerationPort>()(
  'wallpaperdb.asset.bulk-generation.BulkGeneration'
) {}
