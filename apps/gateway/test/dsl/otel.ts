import {
  createInMemoryTracer,
  resetOtelGlobals,
  runTelemetryPrivacyProbe,
  startOtlpCollector,
} from './protocols/otel-protocol.js';

export const otelDsl = {
  startCollector: startOtlpCollector,
  inMemoryTracer: createInMemoryTracer,
  runPrivacyProbe: runTelemetryPrivacyProbe,
  resetGlobals: resetOtelGlobals,
};
