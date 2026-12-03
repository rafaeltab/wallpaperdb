import { Context, Effect } from 'effect';
import type { Unavailable } from '../job/index.js';
import type { PublishedRebase } from '../rebase/index.js';
import type { ActionRecord, CiRepairAction } from './action-contract.js';
import { comparisonChanged } from '../rebase/index.js';
import { failAction } from './action-plan.js';
import type { ScheduleStatus, ScheduleStore } from './contract.js';

export interface CiRepair {
  /** Verify current applicable CI and that any replacement is published on the same comparison. */
  observe(
    comparison: PublishedRebase,
    repairing: boolean
  ): Effect.Effect<
    | { readonly kind: 'pending' | 'superseded' }
    | { readonly kind: 'failed' | 'passing'; readonly head: string },
    Unavailable
  >;
  /** Start or reconcile an isolated worker for this exact action. */
  run(
    action: CiRepairAction,
    comparison: PublishedRebase
  ): Effect.Effect<'pending' | 'stopped', Unavailable>;
  release?(action: CiRepairAction, comparison: PublishedRebase): Effect.Effect<void>;
}
export const CiRepair = Context.Service<CiRepair>('wallpaperdb.factory.CiRepair');

function repairSources(plan: readonly ActionRecord[]) {
  const latest = new Map<number, { id: string; revision: number; comparison: PublishedRebase }>();
  for (const record of plan) {
    if (
      record.state !== 'published' ||
      (record.action.kind !== 'rebase' && record.action.kind !== 'ci-repair')
    )
      continue;
    const { pr, url, head, rebase } = record.result;
    if (!rebase) continue;
    const comparison = { pr, url, head, ...rebase };
    if (record.action.kind === 'rebase' && !comparisonChanged(comparison)) continue;
    const revision = record.publishedRevision ?? 0;
    if ((latest.get(comparison.pr)?.revision ?? -1) <= revision)
      latest.set(comparison.pr, { id: record.action.id, revision, comparison });
  }
  return latest;
}

export function reconcileCiRepairs(
  store: ScheduleStore,
  repair: CiRepair,
  status: () => Effect.Effect<ScheduleStatus, Unavailable>,
  hasCapacity: (snapshot: ScheduleStatus) => boolean
) {
  const replace = (
    id: string,
    update: (plan: readonly ActionRecord[], revision: number) => readonly ActionRecord[]
  ) =>
    Effect.gen(function* () {
      for (;;) {
        const state = yield* store.read();
        if (state.paused) return false;
        const plan = state.actions ?? [];
        const next = update(plan, state.revision + 1);
        if (next === plan) return false;
        if (yield* store.save({ ...state, revision: state.revision + 1, actions: next }))
          return true;
      }
    }).pipe(Effect.withSpan('factory.plan.update-ci-repair', { attributes: { id } }));
  return Effect.gen(function* () {
    const state = yield* store.read();
    if (state.paused) return;
    const plan = state.actions ?? [];
    const sources = repairSources(plan);
    const candidates = [...sources.values()];
    // An in-flight repair can be superseded by a later rebase. Reconcile it independently.
    for (const record of plan) {
      const action = record.action;
      if (action.kind !== 'ci-repair' || (record.state !== 'queued' && record.state !== 'running'))
        continue;
      if (sources.get(action.pr)?.id === action.dependsOn[0]) continue;
      yield* replace(action.id, (current) =>
        failAction(current, action.id, 'CI repair was superseded by a later publication')
      );
      const source = plan.find((entry) => entry.action.id === action.dependsOn[0]);
      if (source?.state === 'published' && source.result.rebase) {
        const { rebase, ...pull } = source.result;
        yield* repair.release?.(action, { ...pull, ...rebase }) ?? Effect.void;
      }
    }
    yield* Effect.forEach(
      candidates,
      ({ id: source, revision, comparison }) =>
        Effect.gen(function* () {
          const { pr, head } = comparison;
          const id = `repair:${pr}:${head}:${revision}`;
          const existing = plan.find(({ action }) => action.id === id);
          if (existing?.state === 'failed' || existing?.state === 'published') return;
          const observed = yield* repair.observe(comparison, existing !== undefined);
          if (observed.kind === 'superseded') {
            if (existing?.action.kind === 'ci-repair') {
              yield* replace(id, (current) =>
                failAction(current, id, 'CI repair comparison was superseded')
              );
              yield* repair.release?.(existing.action, comparison) ?? Effect.void;
            }
            return;
          }
          if (observed.kind === 'passing') {
            if (existing?.action.kind === 'ci-repair') {
              yield* replace(id, (current, publishedRevision) =>
                current.map((record) =>
                  record.action.id === id
                    ? {
                        action: record.action,
                        state: 'published',
                        publishedRevision,
                        result: {
                          kind: 'published-pr',
                          pr,
                          url: comparison.url,
                          head: observed.head,
                          rebase: {
                            branch: comparison.branch,
                            target: comparison.target,
                            previousTarget: comparison.target,
                            previousHead: head,
                            onto: comparison.onto,
                            previousChecks: [],
                            classification: 'complex',
                          },
                        },
                      }
                    : record
                )
              );
              yield* repair.release?.(existing.action, comparison) ?? Effect.void;
            }
            return;
          }
          if (observed.kind !== 'failed' || (!existing && observed.head !== head)) return;
          const action: CiRepairAction = {
            id,
            kind: 'ci-repair',
            dependsOn: [source],
            reason: 'Applicable CI failed after a managed rebase',
            pr,
            head,
          };
          if (!existing)
            yield* replace(id, (current) =>
              current.some((record) => record.action.id === id)
                ? current
                : [...current, { action, state: 'queued' }]
            );
          if (existing?.state !== 'running') {
            for (;;) {
              const snapshot = yield* status();
              if (snapshot.state.paused || !hasCapacity(snapshot)) return;
              const actions = snapshot.state.actions ?? [];
              if (!actions.some((record) => record.action.id === id && record.state === 'queued'))
                return;
              if (
                yield* store.save({
                  ...snapshot.state,
                  revision: snapshot.state.revision + 1,
                  actions: actions.map((record) =>
                    record.action.id === id ? { action, state: 'running' } : record
                  ),
                })
              )
                break;
            }
          }
          if ((yield* repair.run(action, comparison)) === 'stopped') {
            yield* replace(id, (current) => failAction(current, id, 'CI repair worker stopped'));
            yield* repair.release?.(action, comparison) ?? Effect.void;
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning('CI repair outcome remains uncertain', {
              pr: comparison.pr,
              operation: error.operation,
            })
          )
        ),
      { concurrency: 4, discard: true }
    );
  });
}
