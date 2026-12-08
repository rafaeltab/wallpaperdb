import { observationStaleAfterMs, type ScheduleSnapshot } from '../observe/index.js';
import { capacityOccupied } from '../plan/index.js';
import { managedRepairs } from './repairs.js';
import { managedReviews } from './reviews.js';
import { managedCIWaits } from './ci-waits.js';
import type { ActivityCategory, FactoryActivity, Reason } from './model.js';
import { timestamp } from './values.js';
import { recoveryActivities } from './recovery.js';
import { managedCoverage } from './activity-coverage.js';
import { appendAnswerActivities } from './activity-answers.js';
import { appendImplementationActivities, appendPublicationActivities } from './job-activity.js';

type Items = FactoryActivity['items'][number][];

// Taxonomy only. Presentation order and summary selection belong to the client.
const categories: readonly ActivityCategory[] = [
  'refreshing-github',
  'refreshing-t3',
  'publishing',
  'reviewing',
  'implementing',
  'restacking',
  'recovering',
  'planning',
  'gathering-planning-context',
  'checking-plan-freshness',
  'waiting-for-ci',
  'waiting-for-answers',
];

const alwaysCovered: ReadonlySet<ActivityCategory> = new Set([
  'refreshing-github',
  'refreshing-t3',
  'publishing',
  'reviewing',
  'restacking',
  'waiting-for-ci',
  'waiting-for-answers',
]);

export function activityFacts(input: ScheduleSnapshot, at: string): FactoryActivity {
  const items = currentActivities(input);
  const managed = managedCoverage(input, items);
  const uncertainty: string[] = [];
  // An owner that reports coordination or an open cycle is known to be busy.
  const coordinating = input.coordinationIdle === false || Boolean(input.state.cycle);
  if (!coordinating && input.coordinationIdle !== true)
    uncertainty.push('Coordination activity coverage is incomplete.');
  uncertainty.push(...managed.uncertainty);
  return {
    observedAt: at,
    items,
    uncertainty,
    coordinating,
    unresolved: managed.unresolved,
    admissionReasons: admissionReasons(input, at),
    coverage: activityCoverage(input, managed, uncertainty.length === 0),
  };
}

function currentActivities(input: ScheduleSnapshot): Items {
  const restacks = (input.restackActivities ?? input.recoveries ?? []).filter(
    (recovery) =>
      recovery.active !== false &&
      recovery.bindingAvailable !== false &&
      ['resolving', 'reviewing', 'verifying', 'publishing'].includes(recovery.phase ?? '')
  );
  const restackPRs = new Set(restacks.map((recovery) => recovery.pr));
  const items: FactoryActivity['items'][number][] = [
    ...managedCIWaits(input),
    ...managedReviews(input),
    ...restacks.map((recovery) => ({
      id: `restack:${recovery.issue}/${recovery.pr}`,
      category: 'restacking' as const,
      lifecycle: 'current' as const,
      issue: recovery.issue,
      pullRequest: Number(recovery.pr.split('/').at(-1)) || null,
      startedAt: timestamp(recovery.startedAt),
      reason: `Managed restack ${recovery.phase}`,
    })),
  ];
  if (input.planningVerification)
    items.push({
      id: `plan-verification:${input.planningVerification.startedAt}`,
      category: 'checking-plan-freshness',
      lifecycle: 'current',
      issue: null,
      pullRequest: null,
      startedAt: timestamp(input.planningVerification.startedAt),
      reason: 'Verifying selected prerequisites using the collected planning snapshot',
    });
  appendImplementationActivities(input, items);
  appendPublicationActivities(input, items, restackPRs);
  items.push(
    ...managedRepairs(input).filter(
      (repair) =>
        repair.category !== 'publishing' &&
        !items.some((item) => item.category === repair.category && item.issue === repair.issue)
    )
  );
  appendPlanningAndGitHubActivities(input, items);
  appendAnswerActivities(input, items);
  appendDiscoveryAndT3Activities(input, items);
  items.push(...recoveryActivities(input, items));
  return items;
}

function appendPlanningAndGitHubActivities(input: ScheduleSnapshot, items: Items) {
  const planning = input.planningActivity;
  if (planning?.current)
    items.push({
      id: planning.current.id,
      category: 'planning',
      lifecycle: 'current',
      issue: null,
      pullRequest: null,
      startedAt: timestamp(planning.current.startedAt),
      reason: 'Advisory model assessing eligible work',
    });
  const source = input.observations;
  if (source.refreshActive === true && source.startedAt !== undefined)
    items.push({
      id: `github-refresh:${source.startedAt}`,
      category: 'refreshing-github',
      lifecycle: 'current',
      issue: null,
      pullRequest: null,
      startedAt: timestamp(source.startedAt),
      reason: 'Reading repository and managed PR metadata',
    });
}

function appendDiscoveryAndT3Activities(input: ScheduleSnapshot, items: Items) {
  for (const item of input.planningDiscovery?.current ?? [])
    items.push({
      id: item.id,
      category: 'gathering-planning-context',
      lifecycle: 'current',
      issue: null,
      pullRequest: null,
      startedAt: timestamp(item.startedAt),
      reason: 'Collecting initial planning inputs',
    });
  if (input.threads?.refreshActive === true && input.threads.startedAt !== undefined)
    items.push({
      id: `t3-refresh:${input.threads.startedAt}`,
      category: 'refreshing-t3',
      lifecycle: 'current',
      issue: null,
      pullRequest: null,
      startedAt: timestamp(input.threads.startedAt),
      reason: 'Reading routine T3 thread metadata',
    });
}

function admissionReasons(input: ScheduleSnapshot, at: string): Reason[] {
  const reasons: Reason[] = [];
  if (input.state.paused) reasons.push({ code: 'paused', message: 'Admissions paused' });
  if (input.state.concurrency !== -1 && capacityOccupied(input) >= input.state.concurrency)
    reasons.push({ code: 'concurrency-full', message: 'Concurrency full' });
  if (input.state.allowance !== -1 && input.state.admissions.length >= input.state.allowance)
    reasons.push({ code: 'allowance-exhausted', message: 'Admission allowance exhausted' });
  if (noReadyMatches(input))
    reasons.push({ code: 'no-ready-matches', message: 'No ready-filter matches' });
  const assessment = currentAssessment(input, at);
  if (assessment?.outcome === 'no-eligible')
    reasons.push({ code: 'planner-no-eligible', message: 'No eligible issues found by planner' });
  else if (!assessment)
    reasons.push({
      code: 'planner-not-assessed',
      message: 'Planner has not assessed the current issues',
    });
  return reasons;
}

function noReadyMatches(input: ScheduleSnapshot) {
  const discovery = input.planningDiscovery;
  const source = input.observations;
  if (discovery && discoveryObserved(discovery))
    return (
      discovery.outcome === 'no-ready-matches' &&
      discovery.current.length === 0 &&
      !newerReadyMatches(source, discovery.completedAt ?? Infinity)
    );
  return (
    source.facts &&
    source.observedAt !== undefined &&
    !source.stale &&
    !source.error &&
    !source.facts.issues.some((issue) => issue.open && issue.candidate)
  );
}

function discoveryObserved(discovery: NonNullable<ScheduleSnapshot['planningDiscovery']>) {
  return (
    discovery.current.length > 0 ||
    discovery.completedAt !== undefined ||
    discovery.failedAt !== undefined
  );
}

function newerReadyMatches(source: ScheduleSnapshot['observations'], completedAt: number) {
  return (
    source.observedAt !== undefined &&
    source.observedAt > completedAt &&
    source.facts?.issues.some((issue) => issue.open && issue.candidate)
  );
}

function currentAssessment(input: ScheduleSnapshot, at: string) {
  // Later discovery or unavailable metadata invalidates retained assessment evidence.
  const assessment = input.planningActivity?.assessment;
  const source = input.observations;
  const discoveryFailedAt = input.planningDiscovery?.failedAt;
  return assessment &&
    !source.stale &&
    !source.error &&
    (discoveryFailedAt === undefined || discoveryFailedAt <= assessment.observedAt) &&
    Date.parse(at) - assessment.observedAt <= observationStaleAfterMs &&
    (source.observedAt ?? 0) <= assessment.startedAt
    ? assessment
    : undefined;
}

function activityCoverage(
  input: ScheduleSnapshot,
  managed: ReturnType<typeof managedCoverage>,
  noUncertainty: boolean
): FactoryActivity['coverage'] {
  const observed: Partial<Record<ActivityCategory, boolean>> = {
    recovering: input.reconciliation !== undefined,
    planning: input.planningActivity !== undefined,
    'gathering-planning-context': Boolean(input.planningDiscovery),
    'checking-plan-freshness': input.planningVerification !== undefined,
  };
  return categories.map((category) => {
    const managedCategory = managed.categories.includes(category);
    const complete = managedCategory
      ? managed.complete
      : noUncertainty || alwaysCovered.has(category) || observed[category];
    return {
      category,
      state: complete ? 'complete' : 'unknown',
      reason: complete
        ? null
        : managedCategory
          ? 'Managed lifecycle observations are missing or incomplete.'
          : 'Lifecycle not yet instrumented.',
    };
  });
}
