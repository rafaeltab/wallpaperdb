import { Effect, Layer } from 'effect';
import type { AnalysisInputs } from '../../src/capabilities/analysis-inputs/index.js';
import { Availability } from '../../src/capabilities/availability/index.js';
import { createHttpApp } from '../../src/http/index.js';

export const analysisToken = 'analysis-service-token';
/** Asset's HTTP application with only its analysis inputs configured. */
export const analysisHttp = <E>(
  analysisInputServices: Layer.Layer<AnalysisInputs, E>,
  analysisServiceToken: string | undefined = analysisToken
) =>
  createHttpApp(
    { nodeEnv: 'test', port: 3003 },
    Layer.succeed(Availability, {
      health: () => Effect.die('unused'),
      ready: () => Effect.die('unused'),
    }),
    { analysisInputServices, analysisServiceToken }
  );
