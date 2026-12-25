import { Effect, Layer } from 'effect';
import { MeasuredAssets } from '../../src/capabilities/analysis/index.js';

export const noMeasuredAssets = Layer.succeed(MeasuredAssets, {
  list: () => Effect.die('Unexpected read of measurements'),
});
