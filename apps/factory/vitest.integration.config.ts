import { defineBaseConfig } from '@wallpaperdb/vitest-config';
import { availableParallelism } from 'node:os';
import { configuration } from './vitest.config.ts';

const availableCores = availableParallelism();

export default defineBaseConfig({
  ...configuration,
  test: {
    ...configuration.test,
    // Extra workers on four cores overlap Git and provider I/O.
    maxWorkers: availableCores === 4 ? 6 : Math.min(5, availableCores),
    name: 'factory-integration',
    include: ['test/**/*.integration.test.ts'],
  },
});
