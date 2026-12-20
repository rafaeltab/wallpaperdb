import { Effect, Layer } from 'effect';
import type { MaterializationConfiguration } from '../materialization/index.js';
import {
  BulkGeneration,
  BulkGenerationStore,
  bulkGenerationLimits,
  bulkGenerationPatterns,
  type PlanningWork,
  type PlanScope,
  type PopulationAsset,
  type SummaryKey,
  type TargetSummary,
} from './contract.js';

const { identifier, idempotencyKey } = bulkGenerationPatterns;
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const keyOf = ({ assetType, target }: SummaryKey) => `${assetType}\u0000${target}`;

/** The scope with its values deduplicated and sorted, so equal requests compare equal. */
function normalizeScope(scope: PlanScope): PlanScope | undefined {
  const values = scope.kind === 'asset-types' ? scope.assetTypes : scope.assetIds;
  const max =
    scope.kind === 'asset-types'
      ? bulkGenerationLimits.maxAssetTypes
      : bulkGenerationLimits.maxAssetIds;
  if (values.length === 0 || values.length > max) return undefined;
  if (!values.every((value) => identifier.test(value))) return undefined;
  const unique = [...new Set(values)].sort(order);
  return scope.kind === 'asset-types'
    ? { kind: 'asset-types', assetTypes: unique }
    : { kind: 'asset-ids', assetIds: unique };
}

const summary = (assetType: string, target: string, configured: boolean): TargetSummary => ({
  assetType,
  target,
  configured,
  applicable: 0,
  new: 0,
  unchanged: 0,
  retired: 0,
});

export function makeBulkGenerationLayer(
  configuration: MaterializationConfiguration,
  options: { readonly populationPage?: number; readonly pagesPerAdvance?: number } = {}
) {
  const populationPage = options.populationPage ?? 100;
  const pagesPerAdvance = options.pagesPerAdvance ?? 10;
  const { revision } = configuration;
  const configured = (assetType: string) =>
    (configuration.targets[assetType] ?? []).map((target) => target.identity);

  /** A configured target applies to an Asset unless the Asset settled it as inapplicable or
   * unqualified under the plan's revision. It is unchanged when settled there without failing, and
   * new otherwise. Settled targets its type no longer configures are retired. */
  function summarize(page: readonly PopulationAsset[], planRevision: string) {
    const totals = new Map<string, TargetSummary>();
    const add = (
      assetType: string,
      target: string,
      isConfigured: boolean,
      field: 'new' | 'unchanged' | 'retired' | undefined
    ) => {
      const key = keyOf({ assetType, target });
      const current = totals.get(key) ?? summary(assetType, target, isConfigured);
      totals.set(
        key,
        field
          ? {
              ...current,
              [field]: current[field] + 1,
              applicable: current.applicable + (field === 'retired' ? 0 : 1),
            }
          : current
      );
    };
    const classify = (outcome: PopulationAsset['outcomes'][number] | undefined) => {
      if (outcome?.revision !== planRevision || outcome.kind === 'failed') return 'new';
      return outcome.kind === 'inapplicable' || outcome.kind === 'unqualified'
        ? undefined
        : 'unchanged';
    };
    for (const asset of page) {
      const targets = new Set(configured(asset.assetType));
      for (const target of targets)
        add(
          asset.assetType,
          target,
          true,
          classify(asset.outcomes.find((item) => item.target === target))
        );
      for (const outcome of asset.outcomes)
        if (!targets.has(outcome.target)) add(asset.assetType, outcome.target, false, 'retired');
    }
    return [...totals.values()];
  }

  return Layer.effect(
    BulkGeneration,
    Effect.gen(function* () {
      const store = yield* BulkGenerationStore;

      const summarizePages = Effect.fnUntraced(function* (claimed: PlanningWork) {
        let work = claimed;
        for (let index = 0; index < pagesPerAdvance; index++) {
          const page = yield* store.population(work, populationPage);
          const done = page.length < populationPage;
          work = yield* store.record(work, {
            cursor: page.at(-1)?.position ?? work.cursor,
            assets: page.length,
            summaries: summarize(page, work.revision),
            done,
          });
          if (done) return;
        }
        // Other plans get a turn between bounded passes.
        yield* store.release(work);
      });

      return BulkGeneration.of({
        configuration: Effect.fn('asset.bulk-generation.configuration')(function* () {
          const activated = yield* store.active();
          if (!activated) return undefined;
          return {
            revision: activated.revision,
            assetTypes: Object.keys(activated.targets)
              .sort(order)
              .map((assetType) => ({
                assetType,
                targets: activated.targets[assetType]?.length ?? 0,
              })),
          };
        }),
        plan: Effect.fn('asset.bulk-generation.plan')(function* (request) {
          const scope = normalizeScope(request.scope);
          if (!scope || !idempotencyKey.test(request.idempotencyKey))
            return { kind: 'rejected', reason: 'invalid-request' } as const;
          const canonical = JSON.stringify({ operation: 'plan', scope });
          if (
            scope.kind === 'asset-types' &&
            !scope.assetTypes.every((type) => Object.hasOwn(configuration.targets, type))
          ) {
            // A type the configuration has since dropped still replays the plan made for it.
            const replayed = yield* store.replay(request.idempotencyKey, canonical);
            if (replayed?.kind === 'replayed') return replayed;
            return {
              kind: 'rejected',
              reason: replayed ? 'idempotency-conflict' : 'unknown-asset-type',
            } as const;
          }
          const created = yield* store.create({
            planId: `plan_${crypto.randomUUID()}`,
            idempotencyKey: request.idempotencyKey,
            request: canonical,
            revision,
            scope,
            summaries:
              scope.kind === 'asset-types'
                ? scope.assetTypes.flatMap((type) =>
                    configured(type).map((target) => summary(type, target, true))
                  )
                : [],
          });
          return created.kind === 'created' || created.kind === 'replayed'
            ? created
            : ({ kind: 'rejected', reason: created.kind } as const);
        }),
        inspect: Effect.fn('asset.bulk-generation.inspect')(function* (planId, page) {
          const found = yield* store.read(planId);
          if (!found) return { kind: 'unavailable' } as const;
          const limit = Math.max(
            1,
            Math.min(
              bulkGenerationLimits.maxSummaryPage,
              Math.floor(page.limit ?? bulkGenerationLimits.defaultSummaryPage)
            )
          );
          const items = yield* store.summaries(planId, page.after, limit + 1);
          const summaries = items.slice(0, limit);
          const last = summaries.at(-1);
          const { plan, activeRevision } = found;
          return {
            kind: 'plan',
            plan,
            activeRevision,
            readiness:
              plan.revision !== activeRevision
                ? 'stale'
                : plan.state === 'planned'
                  ? 'ready'
                  : 'planning',
            summaries,
            ...(items.length > limit && last
              ? { next: { assetType: last.assetType, target: last.target } }
              : {}),
          } as const;
        }),
        advance: Effect.fn('asset.bulk-generation.advance')(function* () {
          const work = yield* store.claim(revision);
          if (!work) return { progressed: false };
          yield* summarizePages(work);
          return { progressed: true };
        }),
      });
    })
  );
}
