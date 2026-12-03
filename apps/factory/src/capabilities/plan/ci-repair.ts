import { Effect } from 'effect';
import type { Unavailable } from '../job/index.js';
import { comparisonChanged, type PublishedRebase } from '../rebase/index.js';
import type { ActionRecord, CiRepairAction } from './action-contract.js';
import { failAction } from './action-plan.js';
import type { ActionRunner } from './action-runner.js';
import type { ScheduleStatus, ScheduleStore } from './contract.js';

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

export interface CiFailureEvidence {
  readonly pr: number;
  readonly head: string;
  readonly checks: readonly string[];
}

export function ciFailureEvidence(plan: readonly ActionRecord[]): readonly CiFailureEvidence[] {
  const sources = repairSources(plan);
  return plan.flatMap(({ action, state, failingChecks }) =>
    action.kind === 'ci-repair' &&
    state !== 'published' &&
    sources.get(action.pr)?.id === action.dependsOn[0] &&
    failingChecks?.length
      ? [{ pr: action.pr, head: action.head, checks: failingChecks }]
      : []
  );
}

function retainFailure(
  plan: readonly ActionRecord[],
  action: CiRepairAction,
  checks: readonly string[]
): readonly ActionRecord[] {
  const current = plan.find((record) => record.action.id === action.id);
  if (!current) return [...plan, { action, state: 'queued', failingChecks: checks }];
  if (current.state !== 'queued' && current.state !== 'running') return plan;
  const previous = current.failingChecks ?? [];
  const failingChecks = [...new Set([...previous, ...checks])];
  return failingChecks.length === previous.length
    ? plan
    : plan.map((record) => (record === current ? { ...record, failingChecks } : record));
}

export function reconcileCiRepairs(
  store: ScheduleStore,
  runner: Pick<ActionRunner, 'observeRepair' | 'runRepair' | 'releaseRepair'>,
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
        yield* runner.releaseRepair(action, { ...pull, ...rebase });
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
          const observed = yield* runner.observeRepair(
            comparison,
            existing?.action.kind === 'ci-repair' ? existing.action : undefined
          );
          if (observed.kind === 'superseded') {
            if (existing?.action.kind === 'ci-repair') {
              yield* replace(id, (current) =>
                failAction(current, id, 'CI repair comparison was superseded')
              );
              yield* runner.releaseRepair(existing.action, comparison);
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
              yield* runner.releaseRepair(existing.action, comparison);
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
          if (observed.head === head)
            yield* replace(id, (current) => retainFailure(current, action, observed.checks));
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
                    record.action.id === id ? { ...record, action, state: 'running' } : record
                  ),
                })
              )
                break;
            }
          }
          if ((yield* runner.runRepair(action, plan)) === 'stopped') {
            yield* replace(id, (current) => failAction(current, id, 'CI repair worker stopped'));
            yield* runner.releaseRepair(action, comparison);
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
