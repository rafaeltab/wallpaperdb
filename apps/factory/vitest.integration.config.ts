import { defineBaseConfig } from '@wallpaperdb/vitest-config';
import { availableParallelism } from 'node:os';
import { configuration } from './vitest.config.ts';

export default defineBaseConfig({
  ...configuration,
  test: {
    ...configuration.test,
    maxWorkers: Math.min(5, availableParallelism()),
    name: 'factory-integration',
    include: ['test/**/*.integration.test.ts'],
  },
});
