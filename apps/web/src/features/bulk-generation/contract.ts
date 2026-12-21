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
  readonly runId?: string;
  readonly targets: readonly TargetSummary[];
  readonly nextCursor?: string;
}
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
  readonly recovery?: 'new-scoped-plan';
}
export interface BulkGenerationApi {
  configuration(signal?: AbortSignal): Promise<ActiveConfiguration>;
  createPlan(scope: PlanScope, idempotencyKey: string): Promise<PlanReference>;
  plan(planId: string, after?: string, signal?: AbortSignal): Promise<PlanView>;
  startPlan(planId: string, idempotencyKey: string): Promise<RunReference>;
  run(runId: string, signal?: AbortSignal): Promise<RunView>;
  pauseRun(runId: string, idempotencyKey: string): Promise<RunReference>;
  resumeRun(runId: string, idempotencyKey: string): Promise<RunReference>;
}
/** A rejection the operator can act on, with a message safe to show. */
export class BulkGenerationError extends Error {
  readonly name = 'BulkGenerationError';
}
