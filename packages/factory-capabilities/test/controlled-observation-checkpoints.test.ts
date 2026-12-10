import { describe } from 'vitest';
import { controlledObservationCheckpoints } from './fixtures/observation-checkpoints.js';
import { observationCheckpointsContract } from './fixtures/observation-checkpoints-contract.js';
import { drivenAdapterUnitTests } from './helpers/tags.js';

describe('Controlled observation checkpoints contract', drivenAdapterUnitTests, () => {
  observationCheckpointsContract('controlled observation checkpoints', async () => {
    const backing = new Map();
    return {
      store: controlledObservationCheckpoints(backing),
      reopen: () => controlledObservationCheckpoints(backing),
      close: async () => {},
    };
  });
});
