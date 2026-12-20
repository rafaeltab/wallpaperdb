/** The active materialization revision; the dashboard only reads it. */
export interface ActiveConfiguration {
  readonly revision: string;
  readonly assetTypes: readonly { readonly assetType: string; readonly targets: number }[];
}
export type PlanScope =
  | { readonly assetTypes: readonly string[] }
  | { readonly assetIds: readonly string[] };
export interface PlanReference {
  readonly planId: string;
  readonly revision: string;
  readonly highWaterMark: number;
  readonly scope: PlanScope;
  readonly createdAt: string;
}
export interface TargetSummary {
  readonly assetType: string;
  readonly target: string;
  readonly configured: boolean;
  readonly applicable: number;
  readonly new: number;
  readonly unchanged: number;
  readonly retired: number;
}
export type PlanReadiness = 'planning' | 'ready' | 'stale';
export interface PlanView extends PlanReference {
  readonly state: 'planning' | 'planned';
  readonly readiness: PlanReadiness;
  readonly activeRevision: string | null;
  readonly assets: number;
  readonly plannedAt?: string;
  /** The plan's run, once started. */
  readonly runId?: string;
  readonly targets: readonly TargetSummary[];
  readonly nextCursor?: string;
}
/** A paused run is `pausing` until its running files finish. A run that `needs-replan` was
 * replaced by another configuration and never resumes; a new plan recovers its Assets. */
export type RunState =
  | 'planned'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'needs-replan'
  | 'completed'
  | 'completed-with-failures';
export interface RunReference {
  readonly runId: string;
  readonly planId: string;
  readonly revision: string;
  readonly highWaterMark: number;
  readonly scope: PlanScope;
  readonly state: RunState;
  readonly createdAt: string;
  readonly finishedAt?: string;
}
export type FileFailure =
  | {
      readonly kind: 'targets';
      readonly targets: readonly { readonly target: string; readonly reason: string }[];
    }
  | { readonly kind: 'exhausted' };
export interface RunView extends RunReference {
  readonly activeRevision: string | null;
  readonly cursor: number;
  readonly progress: {
    readonly assets: number;
    readonly dispatched: number;
    readonly skipped: number;
    readonly running: number;
    readonly completed: number;
    readonly failed: number;
  };
  readonly running: readonly { readonly assetId: string; readonly dispatchedAt: string }[];
  readonly failures: readonly {
    readonly assetId: string;
    readonly failedAt: string;
    readonly failure: FileFailure;
  }[];
  /** Present with failures: the failed Assets need a new scoped plan. */
  readonly recovery?: 'new-scoped-plan';
}
export interface BulkGenerationApi {
  configuration(signal?: AbortSignal): Promise<ActiveConfiguration>;
  /** Repeating a request with its key returns the original plan. */
  createPlan(scope: PlanScope, idempotencyKey: string): Promise<PlanReference>;
  plan(planId: string, after?: string, signal?: AbortSignal): Promise<PlanView>;
  /** Starting a started plan returns its run; repeating a request with its key replays it. */
  startPlan(planId: string, idempotencyKey: string): Promise<RunReference>;
  run(runId: string, signal?: AbortSignal): Promise<RunView>;
  /** Pausing a paused run changes nothing; repeating a request with its key replays it. */
  pauseRun(runId: string, idempotencyKey: string): Promise<RunReference>;
  /** Resuming continues from durable progress; repeating a request with its key replays it. */
  resumeRun(runId: string, idempotencyKey: string): Promise<RunReference>;
}
/** A rejection the operator can act on, with a message safe to show. */
export class BulkGenerationError extends Error {
  readonly name = 'BulkGenerationError';
}
