import { Effect } from 'effect';
import type { Control, JobStore, Observation, StageRequest } from './contract.js';
import { stageDeliveryIndex } from './delivery.js';

type ManualRepairOrigin = NonNullable<Control['manualRepair']>;

export function recoverManualRepair(store: JobStore) {
  return Effect.gen(function* () {
    const control = yield* store.readControl();
    const origin = control.manualRepair;
    const request = origin?.adoption;
    if (
      request &&
      origin &&
      (control.restart?.index ?? 0) <= origin.index &&
      request.repairOrigin === origin.index &&
      request.threadId === origin.threadId
    )
      yield* store.saveStage(request);
  });
}

export function retainManualRepair(
  store: JobStore,
  stage: StageRequest,
  run: { readonly id: string; readonly ordinal: number }
) {
  return Effect.gen(function* () {
    for (;;) {
      const control = yield* store.readControl();
      if (manualRepairBlocked(control, stage.index) || (control.restart?.index ?? 0) > stage.index)
        return;
      if (yield* store.readStage(stage.index + 1)) return;
      if (hasRetainedRepair(control.manualRepair, stage)) return;
      if (
        yield* store.saveControl({
          ...control,
          revision: control.revision + 1,
          manualRepair: {
            index: stage.index,
            threadId: stage.threadId,
            run: { id: run.id, ordinal: run.ordinal },
          },
        })
      )
        return;
    }
  });
}

export function adoptManualRepair(
  store: JobStore,
  stage: StageRequest,
  observed: Extract<Observation, { kind: 'found' }>,
  control: Control
) {
  return Effect.gen(function* () {
    const adoption = prepareManualAdoption(stage, observed, control);
    if (!adoption) return undefined;
    const { origin, request } = adoption;
    // Linearize against cancellation and fresh Retry before writing the stage.
    // The intent survives a crash between these independently replay-safe steps.
    if (
      !(yield* store.saveControl({
        ...control,
        revision: control.revision + 1,
        manualRepair: { ...origin, adoption: request },
      }))
    )
      return undefined;
    yield* store.saveStage(request);
    const saved = yield* store.readStage(request.index);
    return saved?.stage === request.stage &&
      saved.threadId === request.threadId &&
      saved.observedRunId === request.observedRunId &&
      saved.repairOrigin === request.repairOrigin
      ? saved
      : undefined;
  });
}

function manualRepairBlocked(control: Control, stageIndex: number) {
  return (
    control.cancelled ||
    control.released ||
    control.prerequisite ||
    control.parked?.index === stageIndex
  );
}

function hasRetainedRepair(origin: ManualRepairOrigin | undefined, stage: StageRequest) {
  return (
    origin?.threadId === stage.threadId &&
    (origin.index === stage.index ||
      (stage.repairOrigin === origin.index && stage.observedRunId !== undefined))
  );
}

function prepareManualAdoption(
  stage: StageRequest,
  observed: Extract<Observation, { kind: 'found' }>,
  control: Control
) {
  const origin = control.manualRepair;
  const run = observed.run;
  if (
    manualRepairBlocked(control, stage.index) ||
    stage.stage !== 'implementation' ||
    !origin ||
    !run
  )
    return undefined;
  const previous = previousRepairRun(origin, stage, observed.threadId);
  if (!previous || run.id === previous.id || run.ordinal <= previous.ordinal) return undefined;
  const request: StageRequest = {
    ...stage,
    index: stage.index + 1,
    ordinal: run.ordinal,
    previousRunId: previous.id,
    observedRunId: run.id,
    question: observed.question,
    deliveryIndex: stageDeliveryIndex(stage),
    resume: false,
    maintainerResume: undefined,
    repairOrigin: origin.index,
  };
  return { origin, request };
}

function previousRepairRun(
  origin: ManualRepairOrigin,
  stage: StageRequest,
  observedThreadId: string
) {
  if (origin.threadId !== stage.threadId || observedThreadId !== stage.threadId) return undefined;
  if (stage.index === origin.index) return origin.run;
  if (stage.repairOrigin === origin.index && stage.observedRunId && stage.ordinal !== undefined)
    return { id: stage.observedRunId, ordinal: stage.ordinal };
  return undefined;
}
