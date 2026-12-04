import { Effect } from 'effect';
import type {
  Control,
  Delivery,
  Execution,
  Intent,
  JobStore,
  Observation,
  StageRequest,
  Unavailable,
} from './contract.js';
import { claimedPublicationStage } from './stages.js';

type OwnedObservation = Extract<Observation, { kind: 'found' | 'unverified' }>;

type LandingRetirement =
  | { kind: 'reobserve' }
  | { kind: 'deferred'; execution: Observation }
  | { kind: 'retired'; execution: OwnedObservation; revision: number };

export function retireLandedExecution({
  execution,
  store,
  activeIntent,
  stage,
  owningStage,
  observation,
  before,
  control,
  pr,
}: {
  execution: Execution;
  store: JobStore;
  activeIntent: Intent;
  stage: StageRequest | null;
  owningStage: StageRequest | null;
  observation: OwnedObservation;
  before: Control;
  control: Control;
  pr: Extract<Delivery['pr'], { kind: 'found' }>;
}): Effect.Effect<LandingRetirement, Unavailable> {
  return Effect.gen(function* () {
    const latest = yield* execution.observe(activeIntent, stage ?? undefined);
    if (!sameStoppedOwner(latest, observation.threadId))
      return { kind: 'deferred', execution: latest };
    const idle = execution.isIdle
      ? yield* execution
          .isIdle(latest.threadId, latest.run?.id ?? null)
          .pipe(Effect.catch(() => Effect.succeed(false)))
      : true;
    const unsettled = yield* landingEvidenceUnsettled({
      store,
      stage,
      owningStage,
      initialControl: before,
      currentControl: control,
      observedOwner: observation,
      latestOwner: latest,
      actionId: activeIntent.actionId,
    });
    if (!idle || unsettled) return { kind: 'deferred', execution: latest };
    const revision = control.revision + 1;
    const saved = yield* store.saveControl({
      ...control,
      revision,
      retirement: landedRetirement(pr, latest, stage),
    });
    if (!saved) return { kind: 'reobserve' };
    yield* execution.release?.(activeIntent) ?? Effect.void;
    return { kind: 'retired', execution: latest, revision };
  });
}

function sameStoppedOwner(
  observation: Observation,
  threadId: string
): observation is OwnedObservation {
  return (
    (observation.kind === 'found' || observation.kind === 'unverified') &&
    observation.threadId === threadId &&
    ['completed', 'idle', 'failed', 'interrupted', 'cancelled', 'rolled_back'].includes(
      observation.status
    )
  );
}

function landingEvidenceUnsettled({
  store,
  stage,
  owningStage,
  initialControl,
  currentControl,
  observedOwner,
  latestOwner,
  actionId,
}: {
  store: JobStore;
  stage: StageRequest | null;
  owningStage: StageRequest | null;
  initialControl: Control;
  currentControl: Control;
  observedOwner: OwnedObservation;
  latestOwner: OwnedObservation;
  actionId: Intent['actionId'];
}) {
  return Effect.gen(function* () {
    // A new stage, delivery claim or owning run can invalidate the receipt inspection.
    if (!actionId || currentControl.publication || stage?.stage !== 'publication' || stage.ciRepair)
      return false;
    if (
      owningStage?.index !== stage.index ||
      currentControl.claimed.length !== initialControl.claimed.length
    )
      return true;
    return (
      !sameLandingRun(observedOwner, latestOwner) &&
      (yield* claimedPublicationStage(store, stage, initialControl)) !== null
    );
  });
}

function sameLandingRun(observation: OwnedObservation, latest: OwnedObservation) {
  const run = observation.run;
  const next = latest.run;
  return run && next && run.id === next.id && run.ordinal === next.ordinal;
}

function landedRetirement(
  pr: Extract<Delivery['pr'], { kind: 'found' }>,
  observation: OwnedObservation,
  stage: StageRequest | null
): NonNullable<Control['retirement']> {
  const run = observation.run;
  return {
    publication: { url: pr.url, commit: pr.commit, base: pr.base, lifecycle: pr.lifecycle },
    execution: {
      threadId: observation.threadId,
      status: observation.status,
      run: run ? { id: run.id, ordinal: run.ordinal } : undefined,
    },
    stageIndex: stage?.index,
  };
}
