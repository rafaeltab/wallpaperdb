import { answerRunCurrent, type Control, type Delivery, type Status } from '../job/index.js';
import type { ScheduleSnapshot } from '../observe/index.js';
import type { FactoryActivity } from './model.js';
import { timestamp } from './values.js';

type Job = Extract<Status, { kind: 'job' }>;
type Item = FactoryActivity['items'][number];
type Retained = NonNullable<Control['answerWait']>;
type Parked = NonNullable<Control['parked']>;

export function appendAnswerActivities(input: ScheduleSnapshot, items: Item[]) {
  for (const admission of input.state.admissions) {
    const control = input.localWork.find((work) => work.intent?.issue === admission.issue)?.control;
    if (answerOwnerReleased(control)) continue;
    const job = input.jobs.find(
      (candidate) => candidate.kind === 'job' && candidate.intent.issue === admission.issue
    );
    if (job?.kind !== 'job') continue;
    const answer = jobAnswer(job, control);
    if (!answer) continue;
    // A current answer wait supersedes provisional publication until reconciliation catches up.
    const publication = items.findIndex(
      (item) => item.category === 'publishing' && item.issue === admission.issue
    );
    if (publication !== -1) items.splice(publication, 1);
    items.push(answer);
  }
  appendRecoveryAnswers(input, items);
}

function answerOwnerReleased(control: Control | undefined) {
  return control && (control.cancelled || control.retirement || control.released);
}

function jobAnswer(job: Job, control: Control | undefined): Item | undefined {
  const question = openJobQuestion(job, control);
  if (!question) return undefined;
  const retained = control?.answerWait?.question;
  return {
    id: `answer:${job.intent.id}/${question.id}`,
    category: 'waiting-for-answers',
    lifecycle: 'current',
    issue: job.intent.issue,
    pullRequest: null,
    startedAt: timestamp(
      question.startedAt ?? (retained?.id === question.id ? retained.startedAt : undefined)
    ),
    reason: question.text,
  };
}

function openJobQuestion(job: Job, control: Control | undefined) {
  const { answerWait: retained, parked } = control ?? {};
  const index = job.stageIndex ?? job.resume?.index;
  const currentRetained = onStage(retained, index);
  const stale = currentRetained !== undefined && executionAdvanced(job.execution, currentRetained);
  const delivery = stale ? undefined : job.delivery;
  if (delivery?.ready || delivery?.landed) return undefined;
  const question = selectQuestion(job, delivery, currentRetained, onStage(parked, index), stale);
  return question && !questionClosed(question.id, job.execution, retained, parked, stale)
    ? question
    : undefined;
}

function onStage<T extends { index: number }>(
  record: T | undefined,
  index: number | undefined
): T | undefined {
  return record && (index === undefined || record.index === index) ? record : undefined;
}

function executionAdvanced(execution: Job['execution'], retained: Retained) {
  return (
    execution.kind === 'found' &&
    execution.run !== undefined &&
    !answerRunCurrent(retained.run, execution.run)
  );
}

function selectQuestion(
  job: Job,
  delivery: Job['delivery'],
  retained: Retained | undefined,
  parked: Parked | undefined,
  stale: boolean
) {
  const observed = provisionalQuestion(job, stale);
  const activity = delivery?.activity;
  if (activity && activity !== 'awaiting-answer' && !observed) return undefined;
  const current =
    delivery?.question ?? (retained?.closed ? undefined : retained?.question) ?? observed;
  return current ?? parkedQuestion(parked, retained, activity, stale);
}

function provisionalQuestion(job: Job, stale: boolean) {
  // Reconciled delivery owns the question; raw execution can be from an older run.
  // Only provisional observations need the direct execution fallback.
  return !stale && job.controlRevision === undefined && job.execution.kind === 'found'
    ? job.execution.question
    : undefined;
}

function parkedQuestion(
  parked: Parked | undefined,
  retained: Retained | undefined,
  activity: Delivery['activity'],
  stale: boolean
) {
  if (!parked || stale || (activity && activity !== 'awaiting-answer')) return undefined;
  if (!retained) return parked.question;
  if (
    parked.run &&
    retained.run &&
    parked.run.id !== retained.run.id &&
    parked.run.ordinal > retained.run.ordinal
  )
    return parked.question;
  return undefined;
}

function questionClosed(
  id: string,
  execution: Job['execution'],
  retained: Retained | undefined,
  parked: Parked | undefined,
  stale: boolean
) {
  return (
    (parked?.closed && parked.question.id === id) ||
    (retained?.closed && retained.question?.id === id) ||
    (!stale && executionAnswerClosed(execution, id))
  );
}

function executionAnswerClosed(execution: Job['execution'], id: string) {
  return (
    execution.kind === 'found' &&
    (execution.closedQuestions?.includes(id) || execution.answeredQuestions?.includes(id))
  );
}

function appendRecoveryAnswers(input: ScheduleSnapshot, items: Item[]) {
  for (const recovery of input.recoveries ?? []) {
    const wait =
      recovery.phase === 'awaiting-answer' && recovery.question && recovery.questionId
        ? {
            id: recovery.questionId,
            text: recovery.question,
            startedAt: recovery.questionStartedAt,
          }
        : recovery.phase === undefined && recovery.bindingAvailable === false
          ? recovery.answerWait
          : undefined;
    if (!wait) continue;
    items.push({
      id: `recovery-answer:${recovery.issue}/${recovery.pr}`,
      category: 'waiting-for-answers',
      lifecycle: 'current',
      issue: recovery.issue,
      pullRequest: Number(recovery.pr.split('/').at(-1)) || null,
      startedAt: timestamp(wait.startedAt),
      reason: wait.text,
    });
  }
}
