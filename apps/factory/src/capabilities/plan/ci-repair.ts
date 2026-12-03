import { Effect } from 'effect';
import type { Unavailable } from '../job/index.js';
import { comparisonChanged, type PublishedRebase } from '../rebase/index.js';
import type { ActionRecord, CiRepairAction } from './action-contract.js';
import { failAction, repairComparison } from './action-plan.js';
import type { ActionRunner } from './action-runner.js';
import type {
  CiFailureEvidence,
  ObservedCiFailure,
  ScheduleStatus,
  ScheduleStore,
} from './contract.js';

const reopenProbeInterval = 15 * 60 * 1000;

type RepairSource = {
  id: string;
  revision: number;
  comparison: PublishedRebase;
  publishedHead: string;
  retired?: true;
  recheckAt?: number;
};

function repairSources(plan: readonly ActionRecord[]) {
  const latest = new Map<number, RepairSource>();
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
        publishedHead: head,
        retired: record.repairRetired,
        recheckAt: record.repairRecheckAt,
      });
  }
  for (const { action, state, advancedFailure } of plan) {
    if (action.kind !== 'ci-repair' || state !== 'failed' || !advancedFailure) continue;
    const source = latest.get(action.pr);
    if (source?.id === action.dependsOn[0] && source.comparison.head === action.head)
      source.comparison = { ...source.comparison, head: advancedFailure.head };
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
  return plan.flatMap(({ action, state, failingChecks, advancedFailure }) => {
    if (action.kind !== 'ci-repair' || state === 'published') return [];
    const revision = versions.get(action.dependsOn[0]) ?? 0;
    const pr = action.pr;
    const evidence = [];
    if (failingChecks?.length && (passing.get(key(pr, action.head)) ?? 0) <= revision)
      evidence.push({ pr, head: action.head, checks: failingChecks });
    if (advancedFailure && (passing.get(key(pr, advancedFailure.head)) ?? 0) <= revision)
      evidence.push({ pr, ...advancedFailure });
    return evidence;
  });
}

function repairsFor(plan: readonly ActionRecord[], source: string) {
  return plan.filter(({ action }) => action.kind === 'ci-repair' && action.dependsOn[0] === source);
}

function activeRepair(record: ActionRecord | undefined) {
  return record?.state === 'queued' || record?.state === 'running' ? record : undefined;
}

function hasFailedRepair(attempts: readonly ActionRecord[], head: string) {
  return attempts.some(
    (record) =>
      record.state === 'failed' &&
      record.action.kind === 'ci-repair' &&
      ((record.action.head === head && !!record.failingChecks?.length) ||
        record.advancedFailure?.head === head)
  );
}

function newRepairAction(source: RepairSource, count: number, reason: string): CiRepairAction {
  const { pr, head } = source.comparison;
  return {
    id: `repair:${pr}:${head}:${source.revision}:${count + 1}`,
    kind: 'ci-repair',
    dependsOn: [source.id],
    reason,
    pr,
    head,
  };
}

function recordFailure(
  plan: readonly ActionRecord[],
  source: RepairSource,
  observation: ObservedCiFailure
) {
  const { head, checks } = observation;
  const attempts = repairsFor(plan, source.id);
  const current = activeRepair(attempts.at(-1));
  let repaired: ActionRecord;
  if (current) {
    const previous = current.failingChecks ?? [];
    const combined = [...new Set([...previous, ...checks])];
    if (combined.length === previous.length && current.ciPassProbe === undefined)
      return { plan, record: current };
    repaired = { ...current, failingChecks: combined, ciPassProbe: undefined };
  } else {
    const attempted = new Set(
      (source.retired ? [] : attempts).flatMap((record) =>
        record.state === 'failed' &&
        record.action.kind === 'ci-repair' &&
        (record.action.head === head || record.advancedFailure?.head === head)
          ? (record.attemptedChecks ?? [])
          : []
      )
    );
    if (checks.every((name) => attempted.has(name))) {
      const last = attempts.at(-1);
      return {
        plan:
          last?.ciPassProbe === undefined
            ? plan
            : plan.map((record) =>
                record === last ? { ...record, ciPassProbe: undefined } : record
              ),
        record: undefined,
      };
    }
    repaired = {
      action: newRepairAction(
        source,
        attempts.length,
        'Applicable CI failed after a managed rebase'
      ),
      state: 'queued',
      failingChecks: checks,
    };
  }
  const updated = current
    ? plan.map((record) => (record === current ? repaired : record))
    : [...plan, repaired];
  return {
    plan: source.retired
      ? updated.map((record) =>
          record.state === 'published' && record.action.id === source.id
            ? { ...record, repairRetired: undefined, repairRecheckAt: undefined }
            : record
        )
      : updated,
    record: repaired,
  };
}

function publishPassingRepair(
  plan: readonly ActionRecord[],
  source: RepairSource,
  head: string,
  probe: number | undefined,
  publishedRevision: number,
  workerStopped = false
) {
  const { pr, url, branch, target, onto } = source.comparison;
  const latest = repairSources(plan).get(pr);
  if (latest?.id !== source.id || latest.comparison.head !== source.comparison.head) return plan;
  const attempts = repairsFor(plan, source.id);
  const last = attempts.at(-1);
  if (probe === undefined || last?.ciPassProbe !== probe) return plan;
  const active = activeRepair(last);
  if (!active && (head !== source.comparison.head || !hasFailedRepair(attempts, head))) {
    return plan;
  }
  const publication: ActionRecord = {
    action:
      active?.action ??
      newRepairAction(
        source,
        attempts.length,
        'Applicable CI passed after the repair worker stopped'
      ),
    state: 'published',
    publishedRevision,
    ...(active?.state === 'running' && !workerStopped && { repairSlot: true }),
    result: {
      kind: 'published-pr',
      pr,
      url,
      head,
      rebase: {
        branch,
        target,
        previousTarget: target,
        previousHead: source.publishedHead,
        onto,
        previousChecks: [],
        classification: 'complex',
      },
    },
  };
  return active
    ? plan.map((record) => (record === active ? publication : record))
    : [...plan, publication];
}

function recordAdvancedFailure(
  plan: readonly ActionRecord[],
  action: CiRepairAction,
  head: string,
  checks: readonly string[]
) {
  const source = repairSources(plan).get(action.pr);
  if (source?.id !== action.dependsOn[0] || source.comparison.head !== action.head) return plan;
  const active = activeRepair(plan.find((record) => record.action.id === action.id));
  if (!active) return plan;
  const previous = active.advancedFailure;
  const combined = previous?.head === head ? [...new Set([...previous.checks, ...checks])] : checks;
  if (
    previous?.head === head &&
    previous.checks.length === combined.length &&
    active.ciPassProbe === undefined
  )
    return plan;
  return plan.map((record) =>
    record === active
      ? { ...record, advancedFailure: { head, checks: combined }, ciPassProbe: undefined }
      : record
  );
}

function stopRepair(
  plan: readonly ActionRecord[],
  action: CiRepairAction,
  attemptedChecks: readonly string[],
  observed: { readonly head: string; readonly checks: readonly string[] }
) {
  const active = activeRepair(plan.find((record) => record.action.id === action.id));
  if (!active) return plan;
  const advancedFailure =
    active.advancedFailure?.head === observed.head ? active.advancedFailure : undefined;
  const ended = failAction(plan, action.id, 'CI repair worker stopped').map((record) =>
    record.state === 'failed' && record.action.id === action.id
      ? { ...record, attemptedChecks, advancedFailure, repairSlot: undefined }
      : record
  );
  const latest = repairSources(ended).get(action.pr);
  return latest?.id === action.dependsOn[0] && latest.comparison.head === observed.head
    ? recordFailure(ended, latest, { ...latest.comparison, checks: observed.checks }).plan
    : ended;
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
      const { plan: actions, record } = recordFailure(plan, source, observation);
      if (
        actions === plan ||
        (yield* store.save({ ...state, revision: state.revision + 1, actions }))
      )
        return record;
    }
  }).pipe(
    Effect.withSpan('factory.plan.retain-ci-failure', { attributes: { pr: observation.pr } })
  );
}

export function reconcileCiRepairs(
  store: ScheduleStore,
  runner: Pick<ActionRunner, 'observeRepair' | 'runRepair' | 'canReleaseRepair' | 'releaseRepair'>,
  status: () => Effect.Effect<ScheduleStatus, Unavailable>,
  hasCapacity: (snapshot: ScheduleStatus) => boolean,
  now: number
) {
  const replace = (
    id: string,
    update: (plan: readonly ActionRecord[], revision: number) => readonly ActionRecord[],
    whilePaused = false
  ) =>
    Effect.gen(function* () {
      for (;;) {
        const state = yield* store.read();
        if (state.paused && !whilePaused) return undefined;
        const plan = state.actions ?? [];
        const revision = state.revision + 1;
        const next = update(plan, revision);
        if (next === plan) return undefined;
        if (yield* store.save({ ...state, revision, actions: next })) return revision;
      }
    }).pipe(Effect.withSpan('factory.plan.update-ci-repair', { attributes: { id } }));
  const beginPassProbe = (source: RepairSource, attempt: ActionRecord) =>
    replace(attempt.action.id, (plan, ciPassProbe) => {
      const current = repairSources(plan).get(source.comparison.pr);
      if (current?.id !== source.id || current.comparison.head !== source.comparison.head)
        return plan;
      const last = repairsFor(plan, source.id).at(-1);
      if (last?.action.id !== attempt.action.id || last.state !== attempt.state) return plan;
      return plan.map((record) => (record === last ? { ...record, ciPassProbe } : record));
    });
  return Effect.gen(function* () {
    const state = yield* store.read();
    if (state.paused) return;
    const plan = state.actions ?? [];
    const sources = repairSources(plan);
    const publications = [...sources.values()];
    const candidates = publications.filter((source) => !source.retired);
    const retired = publications
      .filter((source) => source.retired && (source.recheckAt ?? 0) <= now)
      .sort((left, right) => (left.recheckAt ?? 0) - (right.recheckAt ?? 0))[0];
    if (retired) candidates.push(retired);
    for (const record of plan) {
      const { action } = record;
      if (action.kind !== 'ci-repair' || !record.repairSlot) continue;
      const comparison = repairComparison(plan, action);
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
      const comparison = repairComparison(plan, action);
      if (record.state === 'queued' && comparison) yield* runner.releaseRepair(action, comparison);
    }
    yield* Effect.forEach(
      candidates,
      (publication) =>
        Effect.gen(function* () {
          const { id: source, comparison, retired } = publication;
          const { head } = comparison;
          if (retired) {
            const scheduled = yield* replace(source, (current) =>
              current.some(
                (record) =>
                  record.action.id === source &&
                  record.state === 'published' &&
                  record.repairRetired
              )
                ? current.map((record) =>
                    record.state === 'published' && record.action.id === source
                      ? { ...record, repairRecheckAt: now + reopenProbeInterval }
                      : record
                  )
                : current
            );
            if (!scheduled) return;
          }
          const attempts = repairsFor(plan, source);
          const last = attempts.at(-1);
          const existing = activeRepair(last);
          const active = existing?.action.kind === 'ci-repair' ? existing.action : undefined;
          const verifyKnownHeadPass = hasFailedRepair(attempts, head);
          const probe =
            last && (active || verifyKnownHeadPass)
              ? yield* beginPassProbe(publication, last)
              : undefined;
          const observed = yield* runner.observeRepair(comparison, active, verifyKnownHeadPass);
          const id = active?.id;
          if (observed.kind === 'superseded' || observed.kind === 'closed') {
            if (id || (observed.kind === 'closed' && !retired))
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
                        ? {
                            ...record,
                            repairRetired: true,
                            repairRecheckAt: now + reopenProbeInterval,
                          }
                        : record
                    )
                  : remaining;
              });
            if (active && existing?.state === 'queued')
              yield* runner.releaseRepair(active, comparison);
            return;
          }
          if (observed.kind === 'passing') {
            const saved = yield* replace(id ?? source, (current, revision) =>
              publishPassingRepair(current, publication, observed.head, probe, revision)
            );
            if (saved && active && existing?.state === 'queued')
              yield* runner.releaseRepair(active, comparison);
            return;
          }
          if (observed.kind === 'pending' && existing?.state !== 'running') return;
          const current =
            observed.kind === 'failed' && observed.head === head
              ? yield* retainCiFailure(store, { ...comparison, checks: observed.checks })
              : existing;
          if (current?.action.kind !== 'ci-repair') return;
          const action = current.action;
          const retainFailure = (failedHead: string, checks: readonly string[]) =>
            failedHead === head
              ? Effect.map(
                  retainCiFailure(store, { ...comparison, checks }),
                  (record) => record?.state === 'running' && record.action.id === action.id
                )
              : Effect.map(
                  replace(
                    action.id,
                    (records) => recordAdvancedFailure(records, action, failedHead, checks),
                    true
                  ),
                  Boolean
                );
          if (observed.kind === 'failed' && observed.head !== head)
            yield* retainFailure(observed.head, observed.checks);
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
            retainFailures: retainFailure,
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
          const park = () =>
            replace(action.id, (current) =>
              current.map((record) =>
                record.state === 'running' && record.action.id === action.id
                  ? { ...record, state: 'queued' }
                  : record
              )
            );
          if (outcome === 'parked') yield* park();
          if (typeof outcome !== 'object') return;

          // A stopped worker may have pushed after the preflight read.
          const beforeFinal = yield* store.read();
          const attempt = repairsFor(beforeFinal.actions ?? [], source).at(-1);
          if (attempt?.state !== 'running' || attempt.action.id !== action.id) return;
          const finalProbe = yield* beginPassProbe(publication, attempt);
          const final = yield* runner.observeRepair(comparison, action).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Stopped repair needs another CI observation', {
                id: action.id,
                operation: error.operation,
              }).pipe(Effect.as(undefined))
            )
          );
          if (final?.kind === 'passing') {
            const saved = yield* replace(action.id, (current, revision) =>
              publishPassingRepair(current, publication, final.head, finalProbe, revision, true)
            );
            if (saved) yield* runner.releaseRepair(action, comparison);
            else yield* park();
          } else if (final?.kind === 'failed') {
            yield* retainFailure(final.head, final.checks);
            if (
              yield* replace(action.id, (current) =>
                stopRepair(current, action, outcome.attemptedChecks, final)
              )
            )
              yield* runner.releaseRepair(action, comparison);
          } else {
            yield* park();
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning('CI repair outcome remains uncertain', {
              pr: publication.comparison.pr,
              operation: error.operation,
            })
          )
        ),
      { concurrency: 4, discard: true }
    );
  });
}
