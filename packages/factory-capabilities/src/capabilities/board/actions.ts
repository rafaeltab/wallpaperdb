import { permissionBlockedMessage } from '../plan/index.js';
import type { ScheduleSnapshot } from '../observe/index.js';
import type { Action, ActionKind, BoardSnapshot, Fact, ItemDetails } from './contract/model.js';
import { entity, jobId, version } from './values.js';
import type { RetryTarget } from './contract.js';
import * as messages from './messages.js';
type MakeAction = (
  kind: ActionKind,
  targetId: Action['targetId'],
  available: boolean,
  message: string,
  basis: unknown
) => Action['id'];
type Factory = BoardSnapshot['meta']['factory'];

export function actions(
  snapshot: BoardSnapshot,
  input: ScheduleSnapshot,
  details: Readonly<Record<string, ItemDetails>>,
  retryTargets: Readonly<Record<string, RetryTarget>>
): BoardSnapshot {
  const result: Record<Action['id'], Action> = {};
  const make: MakeAction = (kind, targetId, available, message, basis) => {
    const id = `action:${kind}/${targetId}` as const;
    const permissionsBlocked =
      input.permissions?.automationBlocked &&
      (kind === 'start' || kind === 'resume' || kind === 'retry' || kind === 'preview-plan');
    result[id] = entity({
      id,
      kind,
      targetId,
      availability:
        available && !permissionsBlocked
          ? {
              state: 'available' as const,
              precondition: version({ scope: snapshot.scopeId, kind, targetId, basis }),
              validUntil: null,
            }
          : {
              state: 'disabled' as const,
              reasons: permissionsBlocked
                ? [{ code: 'permissions-blocked', message: permissionBlockedMessage }]
                : [{ code: 'unavailable', message }],
            },
    });
    return id;
  };
  const factory = snapshot.meta.factory;
  const actionIds = factoryActions(snapshot, input.state, make);
  const workerCapacity = hasWorkerCapacity(factory);
  issueStartActions(snapshot, workerCapacity, make);
  for (const admission of input.state.admissions) {
    jobActions(admission.issue, input, retryTargets, workerCapacity, make);
  }
  return {
    ...snapshot,
    meta: {
      ...snapshot.meta,
      factory: entity({ ...factory, actionIds }),
    },
    entities: {
      ...snapshot.entities,
      actions: result,
      items: itemsWithActions(snapshot, details, result),
    },
  };
}

function factoryActions(
  snapshot: BoardSnapshot,
  state: ScheduleSnapshot['state'],
  make: MakeAction
) {
  const factory = snapshot.meta.factory;
  const configure = make('configure', factory.id, true, '', {
    revision: state.controlsRevision ?? state.revision,
    planning: factory.planning,
  });
  const acknowledge = make(
    'acknowledge-planning-failures',
    factory.id,
    !!factory.planning.notice && factory.planning.notice.acknowledgedAt === null,
    messages.noUnseenPlanningFailures,
    factory.planning.notice
  );
  const currentPlan = snapshot.meta.currentPlanId
    ? snapshot.entities.plans[snapshot.meta.currentPlanId]
    : undefined;
  const preview = make(
    'preview-plan',
    factory.id,
    !currentPlan || currentPlan.phase === 'succeeded' || currentPlan.phase === 'failed',
    messages.planningAttemptOutstanding,
    state.revision
  );
  return [configure, preview, acknowledge];
}

function hasWorkerCapacity(factory: Factory) {
  return (
    !factory.paused &&
    (factory.concurrency.limit.kind === 'unlimited' ||
      factory.concurrency.occupied < factory.concurrency.limit.maximum)
  );
}

function issueStartActions(snapshot: BoardSnapshot, workerCapacity: boolean, make: MakeAction) {
  const { admission } = snapshot.meta.factory;
  const capacity =
    workerCapacity &&
    (admission.limit.kind === 'unlimited' || admission.consumed < admission.limit.maximum);
  for (const i of Object.values(snapshot.entities.issues))
    make('start', i.id, capacity && i.eligibility.state === 'allowed', messages.startPrevented, {
      eligibility: i.eligibility,
      metadata: observedValue(i.metadata),
      project: observedValue(i.project),
    });
}

/** Observation bookkeeping is not new information about the issue. */
function observedValue<T>(fact: Fact<T>) {
  return fact.state === 'known' ? { value: fact.value } : { reason: fact.reason };
}

function jobActions(
  issue: number,
  input: ScheduleSnapshot,
  retryTargets: Readonly<Record<string, RetryTarget>>,
  workerCapacity: boolean,
  make: MakeAction
) {
  const current = input.jobs.find((job) => job.kind === 'job' && job.intent.issue === issue);
  const work = input.localWork.find((local) => local.intent?.issue === issue);
  const id = jobId(issue);
  const cancelled = work?.control.cancelled;
  const retryCapacity =
    workerCapacity && !(input.state.resuming ?? []).some((claim) => claim.issue === issue);
  retryAction(id, retryTargets[`action:retry/${id}`], !cancelled && retryCapacity, make);
  continuationActions(id, current, work, make);
}

function continuationActions(
  id: ReturnType<typeof jobId>,
  current: ScheduleSnapshot['jobs'][number] | undefined,
  work: ScheduleSnapshot['localWork'][number] | undefined,
  make: MakeAction
) {
  const basis = { job: work?.intent?.id, control: work?.control.revision };
  const cancellable = current?.kind === 'job' && !work?.control.cancelled;
  make('cancel', id, cancellable, messages.noCancellableOwningJob, basis);
  const resume = current?.kind === 'job' ? current.resume : null;
  make('resume', id, cancellable && !!resume, messages.noContinuationAvailable, {
    ...basis,
    resume,
  });
}

function retryAction(
  id: ReturnType<typeof jobId>,
  target: RetryTarget | undefined,
  available: boolean,
  make: MakeAction
) {
  make(
    'retry',
    id,
    !!target && available,
    target ? messages.retryPrevented : messages.noRetryableImplementationAttempt,
    target
  );
}

function itemsWithActions(
  snapshot: BoardSnapshot,
  details: Readonly<Record<string, ItemDetails>>,
  actions: Readonly<Record<Action['id'], Action>>
) {
  return Object.fromEntries(
    Object.values(snapshot.entities.items).map((item) => {
      const targets = [
        ...(item.subject.kind === 'issue' ? [item.subject.issueId] : []),
        ...item.jobIds,
      ];
      const actionIds = Object.values(actions)
        .filter((a) => targets.some((t) => t === a.targetId))
        .map((a) => a.id);
      const pr =
        item.subject.kind === 'pull-request'
          ? snapshot.entities.pullRequests[item.subject.pullRequestId]
          : undefined;
      return [
        item.id,
        {
          ...item,
          actionIds,
          version: version({
            base: item.version,
            pr: pr?.version,
            questions: details[item.id]?.questions,
            actionIds,
            checkRuns: details[item.id]?.checkRuns,
          }),
        },
      ];
    })
  );
}
