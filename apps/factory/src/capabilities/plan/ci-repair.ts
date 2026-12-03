import { Effect } from 'effect';
import type { Unavailable } from '../job/index.js';
import { comparisonChanged, type PublishedRebase } from '../rebase/index.js';
import type { ActionRecord, CiRepairAction } from './action-contract.js';
import { failAction } from './action-plan.js';
import type { ActionRunner } from './action-runner.js';
import type {
  CiFailureEvidence,
  ObservedCiFailure,
  ScheduleStatus,
  ScheduleStore,
} from './contract.js';

function repairSources(plan: readonly ActionRecord[]) {
  const latest = new Map<
    number,
    { id: string; revision: number; comparison: PublishedRebase; retired?: true }
  >();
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
      latest.set(comparison.pr, {
        id: record.action.id,
        revision,
        comparison,
        retired: record.repairRetired,
      });
  }
  return latest;
}

export function ciFailureEvidence(plan: readonly ActionRecord[]): readonly CiFailureEvidence[] {
  const versions = new Map<string, number>();
  const passing = new Map<string, number>();
  const key = (pr: number, head: string) => `${pr}:${head}`;
  for (const record of plan) {
    if (record.state !== 'published') continue;
    const revision = record.publishedRevision ?? 0;
    versions.set(record.action.id, revision);
    if (record.action.kind === 'ci-repair') {
      const current = key(record.result.pr, record.result.head);
      passing.set(current, Math.max(revision, passing.get(current) ?? 0));
    }
  }
  return plan.flatMap(({ action, state, failingChecks }) =>
    action.kind === 'ci-repair' &&
    state !== 'published' &&
    (passing.get(key(action.pr, action.head)) ?? 0) <= (versions.get(action.dependsOn[0]) ?? 0) &&
    failingChecks?.length
      ? [{ pr: action.pr, head: action.head, checks: failingChecks }]
      : []
  );
}

function repairsFor(plan: readonly ActionRecord[], source: string) {
  return plan.filter(({ action }) => action.kind === 'ci-repair' && action.dependsOn[0] === source);
}

function activeRepair(record: ActionRecord | undefined) {
  return record?.state === 'queued' || record?.state === 'running' ? record : undefined;
}

/** Record an authoritative failure on the current managed comparison before a rerun can hide it. */
export function retainCiFailure(store: ScheduleStore, observation: ObservedCiFailure) {
  return Effect.gen(function* () {
    for (;;) {
      const state = yield* store.read();
      if (!observation.checks.length) return undefined;
      const plan = state.actions ?? [];
      const source = repairSources(plan).get(observation.pr);
      if (
        !source ||
        source.comparison.head !== observation.head ||
        source.comparison.branch !== observation.branch ||
        source.comparison.target !== observation.target
      )
        return undefined;
      const attempts = repairsFor(plan, source.id);
      const current = activeRepair(attempts.at(-1));
      let repaired: ActionRecord;
      if (current) {
        const previous = current.failingChecks ?? [];
        const checks = [...new Set([...previous, ...observation.checks])];
        if (checks.length === previous.length) return current;
        repaired = { ...current, failingChecks: checks };
      } else {
        const attempted = new Set(
          (source.retired ? [] : attempts).flatMap((record) =>
            record.state === 'failed' ? (record.attemptedChecks ?? record.failingChecks ?? []) : []
          )
        );
        if (observation.checks.every((name) => attempted.has(name))) return undefined;
        const { pr, head, checks } = observation;
        repaired = {
          action: {
            id: `repair:${pr}:${head}:${source.revision}:${attempts.length + 1}`,
            kind: 'ci-repair',
            dependsOn: [source.id],
            reason: 'Applicable CI failed after a managed rebase',
            pr,
            head,
          },
          state: 'queued',
          failingChecks: checks,
        };
      }
      const updated = current
        ? plan.map((record) => (record === current ? repaired : record))
        : [...plan, repaired];
      const actions = source.retired
        ? updated.map((record) =>
            record.state === 'published' && record.action.id === source.id
              ? { ...record, repairRetired: undefined }
              : record
          )
        : updated;
      if (yield* store.save({ ...state, revision: state.revision + 1, actions })) return repaired;
    }
  }).pipe(
    Effect.withSpan('factory.plan.retain-ci-failure', { attributes: { pr: observation.pr } })
  );
}

export function reconcileCiRepairs(
  store: ScheduleStore,
  runner: Pick<ActionRunner, 'observeRepair' | 'runRepair' | 'canReleaseRepair' | 'releaseRepair'>,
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
    const candidates = [...sources.values()].filter((source) => !source.retired);
    const comparisonFor = (action: CiRepairAction) => {
      const source = plan.find((entry) => entry.action.id === action.dependsOn[0]);
      if (source?.state !== 'published' || !source.result.rebase) return undefined;
      const { rebase, ...pull } = source.result;
      return { ...pull, ...rebase };
    };
    for (const record of plan) {
      const { action } = record;
      if (action.kind !== 'ci-repair' || !record.repairSlot) continue;
      const comparison = comparisonFor(action);
      if (!comparison) continue;
      const inactive = yield* runner.canReleaseRepair(action, comparison).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Repair worker capacity remains uncertain', {
            id: action.id,
            operation: error.operation,
          }).pipe(Effect.as(false))
        )
      );
      if (!inactive) continue;
      if (
        yield* replace(action.id, (current) =>
          current.map((entry) =>
            entry.action.id === action.id ? { ...entry, repairSlot: undefined } : entry
          )
        )
      )
        yield* runner.releaseRepair(action, comparison);
    }
    // An in-flight repair can be superseded by a later rebase. Reconcile it independently.
    for (const record of plan) {
      const action = record.action;
      if (action.kind !== 'ci-repair' || (record.state !== 'queued' && record.state !== 'running'))
        continue;
      const latest = sources.get(action.pr);
      if (latest?.id === action.dependsOn[0] && !latest.retired) continue;
      yield* replace(action.id, (current) =>
        failAction(current, action.id, 'CI repair was superseded by a later publication')
      );
      const comparison = comparisonFor(action);
      if (record.state === 'queued' && comparison) yield* runner.releaseRepair(action, comparison);
    }
    yield* Effect.forEach(
      candidates,
      ({ id: source, comparison }) =>
        Effect.gen(function* () {
          const { pr, head } = comparison;
          const existing = activeRepair(repairsFor(plan, source).at(-1));
          const active = existing?.action.kind === 'ci-repair' ? existing.action : undefined;
          const observed = yield* runner.observeRepair(comparison, active);
          const id = active?.id;
          if (observed.kind === 'superseded' || observed.kind === 'closed') {
            if (id || observed.kind === 'closed')
              yield* replace(source, (current) => {
                const ending =
                  observed.kind === 'closed'
                    ? activeRepair(repairsFor(current, source).at(-1))?.action.id
                    : id;
                const remaining = ending
                  ? failAction(current, ending, 'CI repair comparison was superseded')
                  : current;
                // Retirement and dependent failure must survive restart together.
                return observed.kind === 'closed'
                  ? remaining.map((record) =>
                      record.state === 'published' && record.action.id === source
                        ? { ...record, repairRetired: true }
                        : record
                    )
                  : remaining;
              });
            if (active && existing?.state === 'queued')
              yield* runner.releaseRepair(active, comparison);
            return;
          }
          if (observed.kind === 'passing') {
            if (active && id) {
              yield* replace(id, (current, publishedRevision) =>
                current.map((record) =>
                  record.action.id === id
                    ? {
                        action: record.action,
                        state: 'published',
                        publishedRevision,
                        ...(record.state === 'running' && { repairSlot: true }),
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
              if (existing?.state === 'queued') yield* runner.releaseRepair(active, comparison);
            }
            return;
          }
          if (observed.kind === 'pending' && existing?.state !== 'running') return;
          const current =
            observed.kind === 'failed' && observed.head === head
              ? yield* retainCiFailure(store, { ...comparison, checks: observed.checks })
              : existing;
          if (current?.action.kind !== 'ci-repair') return;
          const action = current.action;
          if (current.state !== 'running') {
            for (;;) {
              const snapshot = yield* status();
              if (snapshot.state.paused || !hasCapacity(snapshot)) return;
              const actions = snapshot.state.actions ?? [];
              if (
                actions.some(
                  (entry) =>
                    entry.repairSlot &&
                    entry.action.kind === 'ci-repair' &&
                    entry.action.pr === action.pr
                )
              )
                return;
              if (
                !actions.some(
                  (record) => record.action.id === action.id && record.state === 'queued'
                )
              )
                return;
              if (
                yield* store.save({
                  ...snapshot.state,
                  revision: snapshot.state.revision + 1,
                  actions: actions.map((record) =>
                    record.action.id === action.id
                      ? { ...record, action, state: 'running' }
                      : record
                  ),
                })
              )
                break;
            }
          }
          const outcome = yield* runner.runRepair(action, plan, {
            allowLaunch: observed.kind === 'failed',
            retainFailures: (checks) =>
              Effect.map(
                retainCiFailure(store, { ...comparison, checks }),
                (record) => record?.state === 'running' && record.action.id === action.id
              ),
            authorizeLaunch: () =>
              Effect.map(
                store.read(),
                (state) =>
                  !state.paused &&
                  (state.actions ?? []).some(
                    (record) => record.state === 'running' && record.action.id === action.id
                  )
              ),
          });
          if (outcome === 'parked')
            yield* replace(action.id, (current) =>
              current.map((record) =>
                record.state === 'running' && record.action.id === action.id
                  ? { ...record, state: 'queued' }
                  : record
              )
            );
          if (typeof outcome === 'object') {
            yield* replace(action.id, (current) =>
              failAction(current, action.id, 'CI repair worker stopped').map((record) =>
                record.state === 'failed' && record.action.id === action.id
                  ? { ...record, attemptedChecks: outcome.attemptedChecks, repairSlot: undefined }
                  : record
              )
            );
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
