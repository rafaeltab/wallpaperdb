import { Effect } from 'effect';
import type {
  Delivery,
  Control,
  Intent,
  Issues,
  JobStore,
  StageEvidence,
  StageRequest,
} from './contract.js';
import { requestReconciliation, retainDependencyRecovery } from './reconciliation.js';
import { providerLimitedDelivery } from './provider-limit.js';

export function dependencyHandback(
  store: JobStore,
  issues: Issues,
  intent: Intent,
  waiting: StageRequest,
  evidence: StageEvidence | null,
  limit: number,
  control: Control
) {
  return Effect.gen(function* () {
    if (!waiting.handback && evidence?.dependencies === undefined) return null;
    const pending: Delivery = {
      stage: waiting.stage,
      commit: waiting.commit,
      ready: false,
      landed: false,
      activity: 'continuation-pending',
      active: true,
    };
    if (evidence?.providerLimited)
      return providerLimitedDelivery(pending, evidence.providerLimited);
    if (!evidence?.idle) return pending;

    // This authority predates execution observation and evidence association.
    // A later snapshot may invalidate it but must never relabel stale evidence.
    const current = yield* store.readControl();
    if (!canUseHandbackEvidence(control, current, waiting.index)) return pending;
    return yield* resolveIdleHandback(
      store,
      issues,
      intent,
      waiting,
      evidence,
      limit,
      control,
      pending
    );
  });
}

function canUseHandbackEvidence(authority: Control, current: Control, index: number) {
  if (
    authority.cancelled ||
    authority.released ||
    current.cancelled ||
    current.released ||
    current.revision !== authority.revision
  )
    return false;

  const successors = [
    authority.reconciliation?.pending,
    authority.manualRepair?.adoption,
    authority.restart,
  ];
  return !successors.some((request) => (request?.index ?? -1) > index);
}

function resolveIdleHandback(
  store: JobStore,
  issues: Issues,
  intent: Intent,
  waiting: StageRequest,
  evidence: StageEvidence,
  limit: number,
  control: Control,
  pending: Delivery
) {
  return Effect.gen(function* () {
    const reconcile = (request = waiting) =>
      requestReconciliation(store, request, evidence, limit, control.revision).pipe(
        Effect.map((delivery) => delivery ?? pending)
      );
    const dependencies = [...new Set(evidence.dependencies)];
    const result = yield* validateHandbackDependencies(issues, intent, dependencies);
    if ((yield* store.readControl()).revision !== control.revision) return pending;

    if (result === 'cycle') {
      const progress = 'Dependency cycle requires maintainer recovery.';
      if (!(yield* retainDependencyRecovery(store, control, waiting, evidence, progress)))
        return pending;
      return { ...pending, activity: 'manual-recovery' as const, active: false, progress };
    }
    if (result === 'invalid') return yield* reconcile();

    const requested = waiting.handback;
    if (requested) {
      const same =
        dependencies.length === requested.length &&
        dependencies.every((value) => requested.includes(value));
      if (!same) return yield* reconcile({ ...waiting, handback: dependencies });
      const delivery = yield* verifyHandbackDelivery(
        store,
        issues,
        intent,
        dependencies,
        control.revision,
        pending
      );
      return delivery ?? (yield* reconcile());
    }

    yield* reserveHandback(store, waiting, evidence, dependencies, control);
    return pending;
  });
}

function validateHandbackDependencies(issues: Issues, intent: Intent, dependencies: string[]) {
  if (
    dependencies.length === 0 ||
    dependencies.length > 100 ||
    !dependencies.every(
      (value) =>
        /^[1-9][0-9]*$/.test(value) &&
        Number.isSafeInteger(Number(value)) &&
        Number(value) !== intent.issue
    )
  )
    return Effect.succeed('invalid' as const);
  return issues.validateDependencies?.(intent, dependencies) ?? Effect.succeed('invalid' as const);
}

function verifyHandbackDelivery(
  store: JobStore,
  issues: Issues,
  intent: Intent,
  dependencies: readonly string[],
  revision: number,
  pending: Delivery
) {
  return Effect.gen(function* () {
    const verified = yield* issues.verifyHandback?.(intent, dependencies) ?? Effect.succeed(false);
    if ((yield* store.readControl()).revision !== revision) return pending;
    if (!verified) return null;
    return {
      ...pending,
      activity: 'dependency-handback' as const,
      handbackRevision: revision,
      active: false,
      progress: 'Dependencies recorded; attempt abandoned for ordinary scheduling.',
    };
  });
}

function reserveHandback(
  store: JobStore,
  waiting: StageRequest,
  evidence: StageEvidence,
  dependencies: readonly string[],
  control: Control
) {
  return Effect.gen(function* () {
    const request: StageRequest = {
      ...waiting,
      index: waiting.index + 1,
      handback: dependencies,
      previousRunId: evidence.runId,
      ordinal: evidence.ordinal + 1,
      resume: true,
      maintainerResume: undefined,
      observedRunId: undefined,
      reconciliation: undefined,
      deliveryIndex: undefined,
      question: undefined,
    };
    // Retain responsibility atomically before immutable instruction creation or send.
    const reserved = yield* store.saveControl({
      ...control,
      revision: control.revision + 1,
      reconciliation: {
        ...(control.reconciliation ?? { attempts: 0, migrated: false }),
        pending: request,
      },
    });
    if (reserved) yield* store.saveStage(request);
  });
}
