import { holdsSlot } from '../plan/index.js';
import { type Control, executionInProgress, type Status } from '../job/index.js';
import { type ProjectionContext, gh, local, t3 } from './context.js';
import { entity, jobId, known, pullId, threadId, timestamp, unknown } from './values.js';
import * as messages from './messages.js';

type Job = Extract<Status, { kind: 'job' }>;
type Execution = Extract<Job['execution'], { kind: 'found' | 'unverified' }>;
type Tables = ProjectionContext['tables'];
type Pull = Tables['pullRequests'][keyof Tables['pullRequests']];
type BoardJob = Tables['jobs'][keyof Tables['jobs']];

const executionStates = new Map<string, 'running' | 'waiting' | 'finished' | 'interrupted'>([
  ['running', 'running'],
  ['preparing', 'running'],
  ['queued', 'running'],
  ['starting', 'running'],
  ['waiting', 'waiting'],
  // The adapter reports a pending maintainer request under its own status.
  ['waiting-for-input', 'waiting'],
  ['completed', 'finished'],
  ['idle', 'finished'],
  ['interrupted', 'interrupted'],
  ['failed', 'interrupted'],
  ['cancelled', 'interrupted'],
  ['rolled_back', 'interrupted'],
]);

export function populateJobs(context: ProjectionContext) {
  const { tables, input, at, ensureIssue } = context;
  for (const admission of input.state.admissions) {
    const { status, control, current, observation, observedAt } = observeJob(
      input,
      admission.issue,
      at
    );
    const issueId = ensureIssue(admission.issue);
    const id = jobId(admission.issue);
    const pullRequestId = bindPull(context, current, control, admission.issue, issueId, observedAt);
    const execution = ownedExecution(current?.execution);
    const owningThreadId = bindThread(
      tables,
      execution,
      control,
      input.threads?.facts,
      issueId,
      pullRequestId
    );
    const unavailable = executionUnavailable(execution, control, observation);
    const resuming = (input.state.resuming ?? []).some((claim) => claim.issue === admission.issue);
    tables.jobs[id] = projectJob({
      id,
      issueId,
      pullRequestId,
      owningThreadId,
      current,
      control,
      execution,
      unavailable,
      observation,
      observedAt,
      executionSettings: current?.intent.execution ?? admission.execution,
      occupiesCapacity: holdsSlot(status ?? { kind: 'empty' }, resuming),
    });
  }
}

function observeJob(input: ProjectionContext['input'], issue: number, at: string) {
  const status = input.jobs.find((job) => job.kind === 'job' && job.intent.issue === issue);
  const control = input.localWork.find((work) => work.intent?.issue === issue)?.control;
  const current = status?.kind === 'job' ? status : undefined;
  const observation = current ? input.observations.items?.[`job:${current.intent.id}`] : undefined;
  const observedAt =
    timestamp(observation?.observedAt) ?? timestamp(input.observations.jobsObservedAt) ?? at;
  return { status, control, current, observation, observedAt };
}

function bindPull(
  { tables, at }: ProjectionContext,
  current: Job | undefined,
  control: Control | undefined,
  issue: number,
  issueId: ReturnType<ProjectionContext['ensureIssue']>,
  observedAt: string
) {
  const delivery = current?.delivery;
  const boundPr = delivery?.pr?.kind === 'found' ? delivery.pr : current?.prerequisite;
  const prUrl = boundPr?.url ?? retainedPullUrl(control);
  const number = prUrl ? Number(prUrl.split('/').at(-1)) : 0;
  const pullRequestId = pullId(number);
  const pr = number ? tables.pullRequests[pullRequestId] : undefined;
  if (!pr) return null;
  const rid = `relationship:binding/${issue}/${number}` as const;
  tables.relationships[rid] = entity({
    id: rid,
    kind: 'issue-pr',
    issueId,
    pullRequestId,
    evidence: known('factory-binding' as const, local, at),
    ownership: 'confirmed' as const,
  });
  tables.pullRequests[pullRequestId] = pullReadiness(pr, delivery, boundPr, observedAt);
  return pullRequestId;
}

function retainedPullUrl(control: Control | undefined) {
  if (!control) return undefined;
  return control.ownership?.prUrl ?? control.prerequisite?.url;
}

function pullReadiness(
  pr: Pull,
  delivery: Job['delivery'],
  verified: Job['prerequisite'] | undefined,
  observedAt: string
): Pull {
  if (
    (!delivery?.ready && !delivery?.landed) ||
    !verified ||
    pr.metadata.state !== 'known' ||
    verified.commit !== pr.metadata.value.comparison.headOid ||
    (verified.base && verified.base !== pr.metadata.value.comparison.baseRef)
  )
    return pr;
  return entity({
    ...pr,
    readiness: {
      state: delivery.landed ? ('landed' as const) : ('ready' as const),
      comparison: pr.metadata.value.comparison,
      verifiedAt: observedAt,
      sourceIds: [local, gh],
    },
  });
}

function bindThread(
  tables: Tables,
  execution: Execution | undefined,
  control: Control | undefined,
  facts: NonNullable<ProjectionContext['input']['threads']>['facts'],
  issueId: ReturnType<ProjectionContext['ensureIssue']>,
  pullRequestId: ReturnType<typeof pullId> | null
) {
  const owner = execution ? execution.threadId : control?.ownership?.threadId;
  if (!owner || !facts) return null;
  const owningThreadId = threadId(facts.environmentId, owner);
  const prior = tables.threads[owningThreadId];
  tables.threads[owningThreadId] = entity({
    id: owningThreadId,
    metadata: prior?.metadata ?? unknown(t3, messages.owningThreadMetadataUnavailable),
    association: {
      state: 'confirmed' as const,
      issueIds: [issueId],
      pullRequestIds: pullRequestId ? [pullRequestId] : [],
      evidence: 'factory-binding' as const,
    },
  });
  return owningThreadId;
}

type JobItemObservation = NonNullable<ProjectionContext['input']['observations']['items']>[string];

function ownedExecution(execution: Job['execution'] | undefined) {
  return execution?.kind === 'found' || execution?.kind === 'unverified' ? execution : undefined;
}

function executionUnavailable(
  execution: Execution | undefined,
  control: Control | undefined,
  observation: JobItemObservation | undefined
) {
  const state = execution && executionState(execution);
  if (state === 'finished' || state === 'interrupted') return false;
  const observationFailed =
    observation?.failedAt !== undefined && observation.failedAt >= (observation.observedAt ?? 0);
  return (
    observationFailed ||
    execution?.kind === 'unverified' ||
    (!execution && Boolean(control?.ownership))
  );
}

function executionState(execution: Execution) {
  if (execution.kind === 'found' && executionInProgress(execution)) return 'running';
  return executionStates.get(execution.status);
}

function jobActivity(current: Job | undefined, control: Control | undefined, unavailable: boolean) {
  const { delivery, execution } = current ?? {};
  const { activity, stage } = delivery ?? {};
  if (control?.cancelled) return 'cancelled';
  if (unavailable) return 'observation-unavailable';
  if (execution?.kind === 'found' && execution.manual && manualContinuationActivity(activity))
    return 'manual-continuation';
  return activity ?? stage ?? 'unknown';
}

function manualContinuationActivity(activity: NonNullable<Job['delivery']>['activity']) {
  return !activity || ['repairing', 'waiting-for-github'].includes(activity);
}

function executionFact(
  execution: Execution | undefined,
  unavailable: boolean,
  observedAt: string
): BoardJob['execution'] {
  if (!execution || unavailable) return unknown(local, messages.owningExecutionNotObserved);
  const state = executionState(execution) ?? 'unknown';
  return known(
    {
      runId: execution.run?.id ?? null,
      state,
    } as const,
    local,
    observedAt
  );
}

type JobProjection = {
  id: ReturnType<typeof jobId>;
  issueId: ReturnType<ProjectionContext['ensureIssue']>;
  pullRequestId: ReturnType<typeof pullId> | null;
  owningThreadId: ReturnType<typeof threadId> | null;
  current: Job | undefined;
  control: Control | undefined;
  execution: Execution | undefined;
  unavailable: boolean;
  observation: JobItemObservation | undefined;
  observedAt: string;
  executionSettings: Job['intent']['execution'];
  occupiesCapacity: boolean;
};

function projectJob({
  id,
  issueId,
  pullRequestId,
  owningThreadId,
  current,
  control,
  execution,
  unavailable,
  observation,
  observedAt,
  executionSettings,
  occupiesCapacity,
}: JobProjection): BoardJob {
  const { delivery, intent, acknowledgement } = current ?? {};
  const { stage, deadline, progress } = delivery ?? {};
  const question = currentQuestion(current, control);
  const { model, observedExecution } = execution?.kind === 'found' ? execution : {};
  return entity({
    id,
    observation,
    issueId,
    pullRequestId,
    threadId: owningThreadId,
    observedModel: model,
    executionSettings,
    observedExecution,
    lastAcceptedDelivery: acknowledgement,
    startedAt: timestamp(intent?.createdAt),
    stage: stage ?? 'unknown',
    activity: jobActivity(current, control, unavailable),
    activityStartedAt: null,
    deadline: timestamp(deadline),
    progress: progress ?? '',
    execution: executionFact(execution, unavailable, observedAt),
    occupiesCapacity,
    cancelled: control?.cancelled ?? false,
    question: question ? { id: question.id, summary: question.text.slice(0, 200) } : null,
  });
}

export function currentQuestion(
  current: Extract<Status, { kind: 'job' }> | undefined,
  control: Control | undefined
) {
  const { delivery, stageIndex, resume } = current ?? {};
  if (delivery?.landed) return undefined;
  const index = stageIndex ?? resume?.index;
  const parked = control?.parked;
  return (
    delivery?.question ??
    (parked && (index === undefined || parked.index === index) ? parked.question : undefined)
  );
}
