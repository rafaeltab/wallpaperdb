import { randomUUID } from 'node:crypto';
import { Effect } from 'effect';
import {
  BulkGenerationFailure,
  type BulkGenerationStorePort,
  type Plan,
  type PlanningWork,
  type PopulationAsset,
  type TargetSummary,
} from '../../src/capabilities/bulk-generation/index.js';

interface StoredPlan {
  plan: Plan;
  cursor: number;
  leaseId: string | null;
  availableAt: number;
}
interface OwnedAsset {
  readonly assetId: string;
  readonly assetType: string;
  readonly position: number;
  deleted: boolean;
  outcomes: PopulationAsset['outcomes'];
}
const keyOf = (summary: { assetType: string; target: string }) =>
  `${summary.assetType}\u0000${summary.target}`;
const compare = (a: TargetSummary, b: TargetSummary) =>
  a.assetType === b.assetType ? (a.target < b.target ? -1 : 1) : a.assetType < b.assetType ? -1 : 1;

/** In-memory plans with the production adapter's idempotency, high-water mark, lease and
 * cursor rules. `addAsset`, `deleteAsset` and `activate` stand in for other capabilities. */
export function controlledBulkGenerationStore(
  options: { readonly leaseMs?: number; readonly now?: () => number } = {}
) {
  const leaseMs = options.leaseMs ?? 30000;
  const now = options.now ?? Date.now;
  let active: string | null = null;
  let activeTargets: Readonly<Record<string, readonly string[]>> = {};
  let position = 0;
  const assets: OwnedAsset[] = [];
  const plans = new Map<string, StoredPlan>();
  const requests = new Map<string, { request: string; planId: string }>();
  const summaries = new Map<string, Map<string, TargetSummary>>();
  const claimLost = () =>
    Effect.fail(new BulkGenerationFailure({ operation: 'record', cause: 'claim-lost' }));
  const workOf = (stored: StoredPlan, leaseId: string): PlanningWork => ({
    planId: stored.plan.planId,
    leaseId,
    scope: stored.plan.scope,
    revision: stored.plan.revision,
    highWaterMark: stored.plan.highWaterMark,
    cursor: stored.cursor,
  });
  const add = (planId: string, page: readonly TargetSummary[]) => {
    const current = summaries.get(planId) ?? new Map<string, TargetSummary>();
    summaries.set(planId, current);
    for (const summary of page) {
      const previous = current.get(keyOf(summary));
      current.set(
        keyOf(summary),
        previous
          ? {
              ...previous,
              applicable: previous.applicable + summary.applicable,
              new: previous.new + summary.new,
              unchanged: previous.unchanged + summary.unchanged,
              retired: previous.retired + summary.retired,
            }
          : summary
      );
    }
  };
  const replayed = (idempotencyKey: string, request: string) => {
    const recorded = requests.get(idempotencyKey);
    if (!recorded) return undefined;
    const stored = plans.get(recorded.planId);
    if (recorded.request !== request || !stored) return { kind: 'idempotency-conflict' } as const;
    return { kind: 'replayed', plan: stored.plan } as const;
  };
  const port: BulkGenerationStorePort = {
    replay: (idempotencyKey, request) => Effect.sync(() => replayed(idempotencyKey, request)),
    active: () =>
      Effect.sync(() =>
        active === null ? undefined : { revision: active, targets: activeTargets }
      ),
    create: (draft) =>
      Effect.sync(() => {
        const recorded = replayed(draft.idempotencyKey, draft.request);
        if (recorded) return recorded;
        if (active !== draft.revision) return { kind: 'configuration-changed' } as const;
        const plan: Plan = {
          planId: draft.planId,
          revision: draft.revision,
          scope: draft.scope,
          highWaterMark: position,
          state: 'planning',
          assets: 0,
          createdAt: new Date(now()),
        };
        plans.set(plan.planId, { plan, cursor: 0, leaseId: null, availableAt: 0 });
        requests.set(draft.idempotencyKey, { request: draft.request, planId: plan.planId });
        add(plan.planId, draft.summaries);
        return { kind: 'created', plan } as const;
      }),
    read: (planId) =>
      Effect.sync(() => {
        const stored = plans.get(planId);
        return stored ? { plan: stored.plan, activeRevision: active } : undefined;
      }),
    summaries: (planId, after, limit) =>
      Effect.sync(() =>
        [...(summaries.get(planId)?.values() ?? [])]
          .sort(compare)
          .filter(
            (summary) =>
              !after ||
              summary.assetType > after.assetType ||
              (summary.assetType === after.assetType && summary.target > after.target)
          )
          .slice(0, limit)
      ),
    claim: (revision) =>
      Effect.sync(() => {
        if (active !== revision) return undefined;
        const at = now();
        const stored = [...plans.values()]
          .filter(
            (item) =>
              item.plan.state === 'planning' &&
              item.plan.revision === revision &&
              item.availableAt <= at
          )
          .sort((a, b) => a.availableAt - b.availableAt)[0];
        if (!stored) return undefined;
        stored.leaseId = randomUUID();
        stored.availableAt = at + leaseMs;
        return workOf(stored, stored.leaseId);
      }),
    population: (work, limit) =>
      Effect.sync(() =>
        assets
          .filter(
            (asset) =>
              !asset.deleted &&
              asset.position > work.cursor &&
              asset.position <= work.highWaterMark &&
              (work.scope.kind === 'asset-types'
                ? work.scope.assetTypes.includes(asset.assetType)
                : work.scope.assetIds.includes(asset.assetId))
          )
          .slice(0, limit)
          .map(({ assetId, assetType, position, outcomes }) => ({
            assetId,
            assetType,
            position,
            outcomes,
          }))
      ),
    record: (work, page) => {
      const stored = plans.get(work.planId);
      if (!stored || stored.leaseId !== work.leaseId || stored.plan.state !== 'planning')
        return claimLost();
      add(work.planId, page.summaries);
      stored.cursor = page.cursor;
      stored.plan = {
        ...stored.plan,
        assets: stored.plan.assets + page.assets,
        ...(page.done ? { state: 'planned', plannedAt: new Date(now()) } : {}),
      };
      if (page.done) stored.leaseId = null;
      else stored.availableAt = now() + leaseMs;
      return Effect.succeed(workOf(stored, work.leaseId));
    },
    release: (work) =>
      Effect.sync(() => {
        const stored = plans.get(work.planId);
        if (stored?.leaseId !== work.leaseId || stored.plan.state !== 'planning') return;
        stored.leaseId = null;
        stored.availableAt = now();
      }),
  };
  return {
    port,
    activate: (revision: string, targets: Readonly<Record<string, readonly string[]>> = {}) => {
      active = revision;
      activeTargets = targets;
    },
    addAsset: (assetType: string, outcomes: PopulationAsset['outcomes'] = []) => {
      const assetId = `asset_${randomUUID()}`;
      position += 1;
      assets.push({ assetId, assetType, position, deleted: false, outcomes });
      return assetId;
    },
    deleteAsset: (assetId: string) => {
      const asset = assets.find((item) => item.assetId === assetId);
      if (asset) asset.deleted = true;
    },
  };
}
