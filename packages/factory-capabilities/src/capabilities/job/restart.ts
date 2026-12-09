import { Effect } from 'effect';
import { associateStage } from './stages.js';
import { settledForMaintainer } from './provider-limit.js';
import type {
  Control,
  Execution,
  Intent,
  JobStore,
  Observation,
  ObservedRun,
  Retry,
  RetryAction,
  StageEvidence,
  StageRequest,
} from './contract.js';

/** Index of the attempt that currently holds authority; the initial attempt is 0. */
export function attemptIndex(control: Pick<Control, 'restart'>): number {
  return control.restart?.index ?? 0;
}

export function attemptIntent(intent: Intent, index: number): Intent {
  return index === 0
    ? intent
    : {
        ...intent,
        id: `${intent.id}:retry-${index}`,
        branch: `${intent.branch}-retry-${index}`,
      };
}

export function restartAction(
  store: JobStore,
  execution: Execution,
  intent: Intent,
  control: Control,
  stage: StageRequest | null,
  observed: Observation
) {
  return Effect.gen(function* () {
    if (restartBlocked(control, stage) || stage?.stage !== 'implementation') return undefined;
    if (!isStoppedPredecessor(stage, observed)) return undefined;
    const evidence = yield* execution.inspectStage(intent, stage);
    if (!matchesRestartEvidence(evidence, stage, observed)) return undefined;
    if (!(yield* associateStage(store, evidence, stage))) return undefined;
    return {
      index: stage.index,
      attempt: attemptIndex(control),
      revision: control.revision,
      threadId: observed.threadId,
      runId: observed.run.id,
      base: intent.base,
    } satisfies RetryAction;
  });
}

function restartBlocked(control: Control, stage: StageRequest | null) {
  return Boolean(
    control.cancelled ||
      control.released ||
      control.dependencyRecovery ||
      stage?.handback !== undefined ||
      control.prerequisite ||
      control.parked?.index === stage?.index
  );
}

type ObservedPredecessor = Extract<Observation, { kind: 'found' }> & {
  readonly run: ObservedRun;
};

function isStoppedPredecessor(
  stage: StageRequest,
  observed: Observation
): observed is ObservedPredecessor {
  return (
    observed.kind === 'found' &&
    stage.threadId === observed.threadId &&
    !observed.question &&
    Boolean(observed.run) &&
    ['completed', 'failed', 'interrupted', 'cancelled'].includes(observed.status)
  );
}

function matchesRestartEvidence(
  evidence: StageEvidence | null,
  stage: StageRequest,
  observed: ObservedPredecessor
) {
  if (!evidence) return false;
  return (
    !evidence.accepted &&
    settledForMaintainer(evidence) &&
    evidence.runId === observed.run.id &&
    evidence.stageIndex === stage.index
  );
}

export function matchesRestart(action: RetryAction | undefined, command: Retry) {
  return (
    action !== undefined &&
    action.index === command.index &&
    action.attempt === command.attempt &&
    action.revision === command.revision &&
    action.threadId === command.threadId &&
    action.runId === command.runId &&
    action.base === command.base
  );
}
