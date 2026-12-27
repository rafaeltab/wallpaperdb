import { expect, it } from 'vitest';
import { otelDsl } from './dsl/otel.js';
import { serviceCompositionTests } from './helpers/tags.js';

it(
  'keeps Handles, query text and OpenSearch reasons out of production logs and traces',
  serviceCompositionTests,
  async () => {
    const telemetry = await otelDsl.runPrivacyProbe();

    for (const control of [
      '/graphql',
      'privacy.export.control',
      'privacy.log.control',
      'parsing_exception',
    ]) {
      expect(telemetry.includes(control), control).toBe(true);
    }
    expect(telemetry.match(/private-?\w+-?marker/gi) ?? []).toEqual([]);
  }
);
