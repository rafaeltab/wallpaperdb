import type { ItemObservation } from './contract.js';

type JobObservation = Extract<ItemObservation, { kind: 'job' }>['value'];
type Execution = JobObservation['execution'];
type ThreadExecution = Extract<Execution, { kind: 'found' | 'unverified' }>;

function hasThread(execution: Execution): execution is ThreadExecution {
  return execution.kind === 'found' || execution.kind === 'unverified';
}

/** Eligibility precedes collection ordering in both buffering and persistence. */
export function jobObservationIsOlder(previous: JobObservation | undefined, next: JobObservation) {
  if (!previous) return false;
  if ((previous.stageIndex ?? -1) > (next.stageIndex ?? -1)) return true;

  const before = previous.execution;
  const after = next.execution;
  if (
    previous.stageIndex !== next.stageIndex ||
    !hasThread(before) ||
    !hasThread(after) ||
    before.threadId !== after.threadId
  )
    return false;

  return (
    repeatsReconciledLifecycle(previous, next, before, after) ||
    regressesStoppedRun(before, after) ||
    regressesRunOrdinal(before, after)
  );
}

// A provisional lifecycle report must not erase a fully reconciled view of
// the same execution. Changed lifecycle facts still publish immediately.
function repeatsReconciledLifecycle(
  previous: JobObservation,
  next: JobObservation,
  before: ThreadExecution,
  after: ThreadExecution
) {
  return (
    previous.controlRevision !== undefined &&
    next.controlRevision === undefined &&
    before.kind === after.kind &&
    before.run?.id === after.run?.id &&
    before.status === after.status &&
    backgroundTasks(before) === backgroundTasks(after) &&
    JSON.stringify(questionLifecycle(before)) === JSON.stringify(questionLifecycle(after))
  );
}

function regressesStoppedRun(before: ThreadExecution, after: ThreadExecution) {
  return (
    !!before.run?.id &&
    before.run.id === after.run?.id &&
    ['completed', 'idle', 'failed', 'interrupted', 'cancelled', 'rolled_back'].includes(
      before.status
    ) &&
    ['running', 'waiting', 'preparing', 'queued', 'starting'].includes(after.status)
  );
}

function regressesRunOrdinal(before: ThreadExecution, after: ThreadExecution) {
  return !!before.run && !!after.run && before.run.ordinal > after.run.ordinal;
}

function backgroundTasks(execution: ThreadExecution) {
  return execution.kind === 'found' ? (execution.backgroundTasks ?? 0) : 0;
}

function questionLifecycle(execution: ThreadExecution) {
  return execution.kind === 'found'
    ? {
        question: execution.question,
        closed: [...(execution.closedQuestions ?? [])].sort(),
        answered: [...(execution.answeredQuestions ?? [])].sort(),
      }
    : null;
}

/** A completed replacement watcher changes execution evidence, not the retained wait ownership.
 * Explicit delivery outcomes, active repairs, questions and stage changes end that retention. */
export function retainedWaitDelivery(previous: JobObservation | undefined, next: JobObservation) {
  if (
    !previous ||
    next.controlRevision !== undefined ||
    next.delivery?.activity !== undefined ||
    previous.intent.id !== next.intent.id ||
    previous.stageIndex !== next.stageIndex
  )
    return next.delivery;

  const delivery = previous.delivery;
  return delivery &&
    canRetainWait(delivery, next.delivery?.commit) &&
    completedWatcher(previous.execution, next.execution)
    ? delivery
    : next.delivery;
}

function canRetainWait(
  delivery: NonNullable<JobObservation['delivery']>,
  nextCommit: string | undefined
) {
  return (
    !delivery.ready &&
    !delivery.landed &&
    ['waiting-for-ci', 'waiting-for-github', 'continuation-pending'].includes(
      delivery.activity ?? ''
    ) &&
    delivery.pr?.kind === 'found' &&
    (nextCommit === delivery.commit || nextCommit === delivery.waitCommit)
  );
}

function completedWatcher(before: Execution, after: Execution) {
  return (
    before.kind === 'found' &&
    after.kind === 'found' &&
    before.threadId === after.threadId &&
    ['completed', 'idle'].includes(after.status) &&
    !after.question &&
    !after.manual
  );
}
