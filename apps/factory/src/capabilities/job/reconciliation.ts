import { Effect } from 'effect';
import { retainManualRepair } from './manual-repair.js';
import type {
  Control,
  Delivery,
  JobStore,
  ReconciliationReason,
  StageEvidence,
  StageRequest,
  Unavailable,
} from './contract.js';

type ReconciliationState = NonNullable<Control['reconciliation']>;
type ReconciliationMode = NonNullable<StageRequest['reconciliation']>;
type ReconciliationDecision =
  | { kind: 'retry'; mode: ReconciliationMode }
  | { kind: 'manual-recovery'; progress: string };

/** New authorizations reserve the counter and immutable instruction together,
 * before its send claim. Recover older pending-only records without resending. */
export function recoverReconciliation(store: JobStore) {
  return Effect.gen(function* () {
    const pending = (yield* store.readControl()).reconciliation?.pending;
    if (pending) yield* store.saveStage(pending);
  });
}
export function requestReconciliation(
  store: JobStore,
  waiting: StageRequest,
  evidence: StageEvidence | null,
  limit: number,
  expectedRevision?: number
): Effect.Effect<Delivery | null, Unavailable> {
  return Effect.gen(function* () {
    if (!evidence?.idle) return null;
    const detail = verificationDetail(evidence.rejection);
    const control = yield* store.readControl();
    if (!hasReconciliationAuthority(control, waiting.index, expectedRevision)) return null;

    const state = control.reconciliation ?? { attempts: 0, migrated: false };
    const pendingDelivery: Delivery = {
      stage: waiting.stage,
      commit: evidence.commit,
      ready: false,
      landed: false,
      activity: 'continuation-pending',
      active: true,
    };
    // The pending instruction is also the authorization high-water mark. Read
    // it from the same revision used below so overlapping observations cannot
    // spend another attempt for a stage whose successor already won.
    if ((state.pending?.index ?? -1) > waiting.index) return pendingDelivery;

    const decision = decideReconciliation(state, waiting, evidence, limit);
    if (decision.kind === 'manual-recovery')
      return yield* recordManualRecovery(
        store,
        control,
        waiting,
        evidence,
        decision.progress,
        expectedRevision !== undefined
      );

    if (!(yield* reserveReconciliation(store, control, state, waiting, evidence, decision.mode))) {
      // This observation lost authority. Keep the slot until a fresh observation
      // validates the winner; never authorize another attempt with stale evidence.
      if ((yield* store.readControl()).cancelled) return null;
      return pendingDelivery;
    }
    yield* recoverReconciliation(store);
    return {
      ...pendingDelivery,
      progress: retryProgress(decision.mode, state.attempts + 1, limit, detail),
    };
  });
}

function verificationDetail(rejection: ReconciliationReason | undefined) {
  if (!rejection) return '';
  if (rejection.kind === 'checks-incomplete')
    return ` Required checks incomplete: ${rejection.checks.join(', ')}.`;
  return ` Verification: ${rejection.kind.replaceAll('-', ' ')}.`;
}

function hasReconciliationAuthority(
  control: Control,
  index: number,
  expectedRevision: number | undefined
) {
  if (expectedRevision !== undefined && control.revision !== expectedRevision) return false;
  return !(
    control.cancelled ||
    control.released ||
    control.dependencyRecovery ||
    control.parked?.index === index
  );
}

function decideReconciliation(
  state: ReconciliationState,
  waiting: StageRequest,
  evidence: StageEvidence,
  limit: number
): ReconciliationDecision {
  const migration = evidence.migrationRequired === true;
  if (
    state.migrated &&
    (migration ||
      (waiting.reconciliation === 'migration' &&
        evidence.migrationRequired !== false &&
        !evidence.accepted))
  )
    return {
      kind: 'manual-recovery',
      progress: 'Agent response migration failed. Maintainer intervention required.',
    };
  if (migration) return { kind: 'retry', mode: 'migration' };
  if (state.attempts >= limit)
    return {
      kind: 'manual-recovery',
      progress:
        'Agent reconciliation attempt limit reached. Maintainer intervention and explicit reset required.',
    };
  return { kind: 'retry', mode: 'state' };
}

function recordManualRecovery(
  store: JobStore,
  control: Control,
  waiting: StageRequest,
  evidence: StageEvidence,
  progress: string,
  revisionBound: boolean
) {
  return Effect.gen(function* () {
    if (revisionBound) {
      if (!(yield* retainDependencyRecovery(store, control, waiting, evidence, progress)))
        return null;
    } else if (waiting.stage === 'implementation') {
      yield* retainManualRepair(store, waiting, { id: evidence.runId, ordinal: evidence.ordinal });
    }
    return {
      stage: waiting.stage,
      commit: evidence.commit,
      ready: false,
      landed: false,
      active: false,
      activity: 'manual-recovery',
      progress,
    } satisfies Delivery;
  });
}

function reserveReconciliation(
  store: JobStore,
  control: Control,
  state: ReconciliationState,
  waiting: StageRequest,
  evidence: StageEvidence,
  mode: ReconciliationMode
) {
  const request: StageRequest = {
    ...waiting,
    reconciliationReason: evidence.rejection,
    index: waiting.index + 1,
    previousRunId: evidence.runId,
    ordinal: evidence.ordinal + 1,
    observedRunId: undefined,
    question: undefined,
    deliveryIndex: undefined,
    resume: true,
    maintainerResume: undefined,
    reconciliation: mode,
  };
  return store.saveControl(
    {
      ...control,
      revision: control.revision + 1,
      reconciliation: {
        attempts: state.attempts + (mode === 'state' ? 1 : 0),
        migrated: state.migrated || mode === 'migration',
        pending: request,
      },
    },
    request
  );
}

function retryProgress(mode: ReconciliationMode, attempt: number, limit: number, detail: string) {
  return mode === 'migration'
    ? 'Migrating agent response to version 1.'
    : `Agent reconciliation attempt ${attempt} of ${limit}.${detail}`;
}

/** A manual dependency decision revokes older completion authority before it is reported. */
export function retainDependencyRecovery(
  store: JobStore,
  control: Control,
  waiting: StageRequest,
  evidence: StageEvidence,
  progress: string
) {
  return store.saveControl({
    ...control,
    revision: control.revision + 1,
    reconciliation: control.reconciliation ?? { attempts: 0, migrated: false },
    dependencyRecovery: {
      index: waiting.index,
      run: { id: evidence.runId, ordinal: evidence.ordinal },
      progress,
    },
  });
}
