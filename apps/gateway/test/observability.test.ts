import { trace } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import { Admission } from '../src/capabilities/admission/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { httpDsl } from './dsl/http.js';
import { otelDsl } from './dsl/otel.js';
import { functionalDetailTests } from './helpers/tags.js';

describe('Effect OpenTelemetry bridge', functionalDetailTests, () => {
  it('parents application spans to the active transport span', async () => {
    const tracer = otelDsl.inMemoryTracer();
    const runtime = await httpDsl.executionRuntime();
    try {
      await trace.getTracer('gateway-contract').startActiveSpan('http.request', async (span) => {
        await runtime.execution.run(
          Admission.use((admission) => admission.admit('visitor', { _tag: 'Valid', cost: 1 }))
        );
        await runtime.execution.run(
          Availability.use((availability) => availability.ready(false, true))
        );
        span.end();
      });

      const spans = await tracer.flushAndReadSpans();
      const parent = spans.find((span) => span.name === 'http.request');
      expect(parent).toBeDefined();
      for (const name of ['admission.admit', 'availability.ready']) {
        const span = spans.find((candidate) => candidate.name === name);
        expect(span).toBeDefined();
        expect(span?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
        expect(span?.spanContext().traceId).toBe(parent?.spanContext().traceId);
      }
    } finally {
      await runtime.dispose();
      await tracer.close();
    }
  });
});
