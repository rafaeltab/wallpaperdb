import type { Facts } from '../observe/index.js';
import type { BoardPlan } from './contract.js';
import type { PlanDetails, BoardSnapshot, PlanAttempt, Tables } from './contract/model.js';
import { entity, issueId, timestamp, unknown } from './values.js';
import { coverageFor } from './coverage.js';
export function includePlan(
  snapshot: BoardSnapshot,
  detail: PlanDetails,
  facts?: Facts
): BoardSnapshot {
  return {
    ...snapshot,
    meta: {
      ...snapshot.meta,
      currentPlanId: detail.attempt.id,
      activity: snapshot.meta.activity
        ? {
            ...snapshot.meta.activity,
            coverage: snapshot.meta.activity.coverage.map((entry) =>
              entry.category !== 'refreshing-github' &&
              ['discovery', 'handoff', 'freshness', 'uncertain'].includes(detail.attempt.phase)
                ? {
                    ...entry,
                    state: 'unknown',
                    reason: 'Planning activity coverage is incomplete.',
                  }
                : entry
            ),
            uncertainty: [
              ...snapshot.meta.activity.uncertainty,
              ...(['discovery', 'handoff', 'freshness', 'uncertain'].includes(detail.attempt.phase)
                ? ['Planning activity coverage is incomplete.']
                : []),
            ],
          }
        : undefined,
      coverage: coverageFor(detail.entities.issues, facts, snapshot.meta.factory.permissions),
    },
    entities: {
      ...snapshot.entities,
      issues: detail.entities.issues,
      plans: { [detail.attempt.id]: detail.attempt },
    },
  };
}
export function planDetails(
  attempt: BoardPlan,
  snapshot: BoardSnapshot,
  basis?: PlanAttempt['basis'],
  currentInputVersion?: string
): PlanDetails {
  const issues = planContextIssues(attempt.result, snapshot.entities.issues);
  const plan: PlanAttempt = entity({
    id: `plan:${attempt.id}`,
    executionSettings: attempt.launch?.execution,
    observedExecution: attempt.launch?.observedExecution,
    startedAt: new Date(attempt.startedAt).toISOString(),
    deadline: timestamp(attempt.launch?.deadline),
    finishedAt: timestamp(attempt.finishedAt),
    phase: planPhase(attempt),
    progress: attempt.detail ?? attempt.phase,
    threadId: planThreadId(snapshot.entities.threads, attempt.launch?.run),
    basis: basis ?? {
      boardCursor: 'unavailable',
      inputVersion: 'unknown',
      controlVersion: 'unknown',
    },
    applicability: planApplicability(attempt.result, basis, currentInputVersion),
    result: attempt.result
      ? {
          selected: attempt.result.selected.map((s) => ({
            issueId: issueId(s.issue),
            reason: s.reason,
            includeCodeFromIssues: s.includeCodeFromIssues.map(issueId),
          })),
          rejected: attempt.result.rejected
            .filter((r) => r.issue > 0)
            .map((r) => ({ issueId: issueId(r.issue), reason: r.reason })),
          deferred: [],
        }
      : null,
  });
  const { repositories, labels, users, sources, threads } = snapshot.entities;
  return {
    attempt: plan,
    entities: { issues, repositories, labels, users, sources, threads },
  };
}

function planContextIssues(result: BoardPlan['result'], existing: Tables['issues']) {
  const issues: Tables['issues'] = { ...existing };
  if (!result) return issues;
  const referenced = new Set<number>();
  for (const selected of result.selected) {
    referenced.add(selected.issue);
    for (const n of selected.includeCodeFromIssues) referenced.add(n);
  }
  for (const rejected of result.rejected) if (rejected.issue > 0) referenced.add(rejected.issue);
  for (const number of referenced) {
    const id = issueId(number);
    if (!issues[id])
      Object.assign(issues, {
        [id]: entity({
          id,
          repositoryId: 'repository:rafaeltab/wallpaperdb',
          number,
          metadata: unknown(
            'source:github',
            'Historical proposal context is not currently observed.'
          ),
          project: unknown('source:github'),
          eligibility: { state: 'unknown', reasons: [], sourceIds: ['source:github'] },
        }),
      });
  }
  return issues;
}

function planPhase(attempt: BoardPlan): PlanAttempt['phase'] {
  const launch = attempt.launch;
  if (!launch) return attempt.phase;
  if (launch.phase === 'uncertain' || launch.phase === 'launch-intent') return 'uncertain';
  return attempt.finishedAt &&
    !launch.retired &&
    launch.phase !== 'succeeded' &&
    launch.phase !== 'failed'
    ? 'uncertain'
    : attempt.phase;
}

function planThreadId(threads: Tables['threads'], run: NonNullable<BoardPlan['launch']>['run']) {
  if (!run) return null;
  return (
    Object.values(threads).find(
      (thread) =>
        thread.metadata.state === 'known' && thread.metadata.value.threadId === run.threadId
    )?.id ?? null
  );
}

function planApplicability(
  result: BoardPlan['result'],
  basis: PlanAttempt['basis'] | undefined,
  currentInputVersion: string | undefined
): PlanAttempt['applicability'] {
  if (result?.kind === 'stale') return 'stale';
  if (!basis || !currentInputVersion) return 'unknown';
  return basis.inputVersion === currentInputVersion ? 'current' : 'stale';
}
