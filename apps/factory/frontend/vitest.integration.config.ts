import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';

const availableCores = availableParallelism();

export default defineNativeConfig({
  test: {
    name: 'factory-frontend-http',
    include: ['dist/compiled/frontend/test/**/*.integration.test.js'],
    testTimeout: 30000,
    maxWorkers: availableCores === 4 ? 3 : Math.min(2, availableCores),
    coverage: {
      enabled: true,
      provider: 'v8',
      reporter: [
        ['lcov', { projectRoot: fileURLToPath(new URL('../../../', import.meta.url)) }],
        'json-summary',
      ],
      include: ['dist/compiled/frontend/src/**/*.js'],
      reportsDirectory: './coverage/integration/frontend',
    },
  },
});
