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
  readonly targets: readonly TargetSummary[];
  readonly nextCursor?: string;
}
export interface BulkGenerationApi {
  configuration(signal?: AbortSignal): Promise<ActiveConfiguration>;
  /** Repeating a request with its key returns the original plan. */
  createPlan(scope: PlanScope, idempotencyKey: string): Promise<PlanReference>;
  plan(planId: string, after?: string, signal?: AbortSignal): Promise<PlanView>;
}
/** A rejection the operator can act on, with a message safe to show. */
export class BulkGenerationError extends Error {
  readonly name = 'BulkGenerationError';
}
