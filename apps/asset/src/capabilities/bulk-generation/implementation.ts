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
  type RunWork,
  type SummaryKey,
  type TargetSummary,
} from './contract.js';
import { dispatches } from './run-states.js';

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

const clampedLimit = (limit: number | undefined, fallback: number, max: number) =>
  Math.max(1, Math.min(max, Math.floor(limit ?? fallback)));

export function makeBulkGenerationLayer(
  configuration: MaterializationConfiguration,
  options: {
    readonly populationPage?: number;
    readonly pagesPerAdvance?: number;
    /** Files of one run whose per-Asset generation may be scheduled at once. */
    readonly runWindow?: number;
  } = {}
) {
  const populationPage = options.populationPage ?? 100;
  const pagesPerAdvance = options.pagesPerAdvance ?? 10;
  const runWindow = options.runWindow ?? 4;
  const { revision } = configuration;
  const configured = (assetType: string) =>
    (configuration.targets[assetType] ?? []).map((target) => target.identity);

  /** A quarantined Asset is new work for every configured target: a plan is its recovery. */
  const classify = (asset: PopulationAsset, target: string, planRevision: string) => {
    const outcome = asset.outcomes.find((item) => item.target === target);
    if (asset.quarantined || outcome?.revision !== planRevision || outcome.kind === 'failed')
      return 'new';
    return outcome.kind === 'inapplicable' || outcome.kind === 'unqualified'
      ? undefined
      : 'unchanged';
  };
  /** An Asset needs generation when a configured target is new work under the revision, or it
   * has an outcome for a target its type no longer configures. */
  const needsWork = (asset: PopulationAsset, runRevision: string) => {
    const targets = configured(asset.assetType);
    return (
      targets.some((target) => classify(asset, target, runRevision) === 'new') ||
      asset.outcomes.some((outcome) => !targets.includes(outcome.target))
    );
  };

  /** The page's Assets the run dispatches, in order, until `room` files are chosen. Assets with
   * nothing to generate are skipped; `cursor` is the position of the last Asset passed. */
  const selectPage = (page: readonly PopulationAsset[], work: RunWork, room: number) => {
    const assetIds: string[] = [];
    let cursor = work.cursor,
      skipped = 0,
      consumed = 0;
    for (const asset of page) {
      const wanted = needsWork(asset, work.revision);
      if (wanted && assetIds.length === room) break;
      if (wanted) assetIds.push(asset.assetId);
      else skipped++;
      cursor = asset.position;
      consumed++;
    }
    return { assetIds, skipped, cursor, consumed };
  };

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
    for (const asset of page) {
      const targets = new Set(configured(asset.assetType));
      for (const target of targets)
        add(asset.assetType, target, true, classify(asset, target, planRevision));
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

      /** Dispatches population pages until the window is full or the population is exhausted.
       * The cursor only passes Assets that were dispatched or skipped. */
      const dispatchPages = Effect.fnUntraced(function* (claimed: RunWork) {
        let work = claimed;
        let dispatched = false;
        for (let index = 0; index < pagesPerAdvance; index++) {
          const room = runWindow - work.running;
          if (work.exhausted || room <= 0) break;
          const page = yield* store.population(work, populationPage);
          const { assetIds, skipped, cursor, consumed } = selectPage(page, work, room);
          const done = page.length < populationPage && consumed === page.length;
          const result = yield* store.dispatch(work, { cursor, assetIds, skipped, done });
          work = result.work;
          dispatched = true;
          if (result.finished) return { work, dispatched, finished: true };
        }
        return { work, dispatched, finished: false };
      });

      const control = Effect.fnUntraced(function* (
        operation: 'pause' | 'resume',
        request: { readonly idempotencyKey: string; readonly runId: string }
      ) {
        if (!idempotencyKey.test(request.idempotencyKey) || !identifier.test(request.runId))
          return { kind: 'rejected', reason: 'invalid-request' } as const;
        const outcome = yield* store[operation]({
          runId: request.runId,
          idempotencyKey: request.idempotencyKey,
          request: JSON.stringify({ operation, runId: request.runId }),
        });
        switch (outcome.kind) {
          case 'changed':
          case 'unchanged':
          case 'replayed':
            return outcome;
          default:
            return { kind: 'rejected', reason: outcome.kind } as const;
        }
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
          const limit = clampedLimit(
            page.limit,
            bulkGenerationLimits.defaultSummaryPage,
            bulkGenerationLimits.maxSummaryPage
          );
          const items = yield* store.summaries(planId, page.after, limit + 1);
          const runId = yield* store.runOf(planId);
          const summaries = items.slice(0, limit);
          const last = summaries.at(-1);
          const { plan, activeRevision } = found;
          return {
            kind: 'plan',
            plan,
            ...(runId ? { runId } : {}),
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
        start: Effect.fn('asset.bulk-generation.start')(function* (request) {
          if (!idempotencyKey.test(request.idempotencyKey) || !identifier.test(request.planId))
            return { kind: 'rejected', reason: 'invalid-request' } as const;
          const outcome = yield* store.start({
            runId: `run_${crypto.randomUUID()}`,
            planId: request.planId,
            idempotencyKey: request.idempotencyKey,
            request: JSON.stringify({ operation: 'start', planId: request.planId }),
          });
          switch (outcome.kind) {
            case 'started':
            case 'replayed':
            case 'already-started':
            case 'overlapping-run':
              return outcome;
            default:
              return { kind: 'rejected', reason: outcome.kind } as const;
          }
        }),
        pause: Effect.fn('asset.bulk-generation.pause')(function* (request) {
          return yield* control('pause', request);
        }),
        resume: Effect.fn('asset.bulk-generation.resume')(function* (request) {
          return yield* control('resume', request);
        }),
        run: Effect.fn('asset.bulk-generation.read-run')(function* (runId) {
          const found = yield* store.readRun(runId, bulkGenerationLimits.maxRunFiles);
          return found ? ({ kind: 'run', ...found } as const) : ({ kind: 'unavailable' } as const);
        }),
        execute: Effect.fn('asset.bulk-generation.execute')(function* () {
          const claimed = yield* store.claimRun(revision);
          if (!claimed) return { progressed: false };
          const settled = yield* store.settle(claimed);
          if (settled.finished) return { progressed: true };
          if (!dispatches(settled.work.state)) {
            // A pausing run, or one needing a replan, only waits for its running files.
            yield* store.releaseRun(settled.work);
            return { progressed: settled.settled > 0 };
          }
          const { work, dispatched, finished } = yield* dispatchPages(settled.work);
          if (!finished) yield* store.releaseRun(work);
          return { progressed: settled.settled > 0 || dispatched };
        }),
      });
    })
  );
}
