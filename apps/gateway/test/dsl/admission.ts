import { Effect, Layer } from 'effect';
import { Admission } from '../../src/capabilities/admission/index.js';
import {
  type AdmissionPolicy,
  ControllableQuota,
  createAdmissionLayer,
  defaultAdmissionPolicy,
  defaultFallbackPolicy,
  MetricObserverProtocol,
  type SharedQuotaMode,
  startAdmissionWithTelemetry,
  startQuotaUsageTelemetry,
  unavailableQuotaLayer,
} from './protocols/admission-protocol.js';

export class InProcessAdmissionDsl {
  constructor(
    readonly admission: Admission,
    readonly events: ReturnType<typeof createAdmissionLayer>['events']
  ) {}

  charge(visitor: string, cost: number) {
    return this.admission.admit(visitor, { _tag: 'Valid', cost });
  }

  rejectInspection(visitor: string) {
    return this.admission.admit(visitor, { _tag: 'Rejected' });
  }
}

export const admissionDsl = {
  defaultFallback: defaultFallbackPolicy,
  defaultPolicy: defaultAdmissionPolicy,
  unavailableQuota: unavailableQuotaLayer,

  controllableQuota(initialMode: SharedQuotaMode = 'available') {
    return new ControllableQuota(initialMode);
  },

  layer: createAdmissionLayer,

  inProcess(
    policy: AdmissionPolicy = defaultAdmissionPolicy,
    options: {
      quota?: Layer.Layer<import('../../src/capabilities/admission/index.js').Quota>;
      recordTelemetry?: boolean;
    } = {}
  ) {
    const built = createAdmissionLayer(policy, options);
    return Admission.pipe(
      Effect.provide(built.layer),
      Effect.map((admission) => new InProcessAdmissionDsl(admission, built.events))
    );
  },

  freshReplica(
    built: ReturnType<typeof createAdmissionLayer>
  ): Effect.Effect<InProcessAdmissionDsl> {
    return Admission.pipe(
      Effect.provide(Layer.fresh(built.layer)),
      Effect.map((admission) => new InProcessAdmissionDsl(admission, built.events))
    );
  },

  observeMetrics() {
    return new MetricObserverProtocol();
  },

  startWithTelemetry: startAdmissionWithTelemetry,
  startUsageTelemetry: startQuotaUsageTelemetry,
};
