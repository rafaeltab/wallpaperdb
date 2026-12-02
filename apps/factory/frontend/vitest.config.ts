import { fileURLToPath } from 'node:url';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';
export default defineNativeConfig({
  test: {
    name: 'factory-frontend',
    projects: [
      {
        extends: true,
        test: {
          name: 'factory-frontend-node',
          environment: 'node',
          include: ['dist/compiled/frontend/test/**/*.unit.test.js'],
        },
      },
      {
        extends: true,
        test: {
          name: 'factory-frontend-dom',
          environment: 'jsdom',
          setupFiles: ['dist/compiled/frontend/test/dependency-link-worker.setup.js'],
          include: ['dist/compiled/frontend/test/**/*.dom.test.js'],
        },
      },
    ],
    coverage: {
      enabled: true,
      provider: 'v8',
      reporter: [
        ['lcov', { projectRoot: fileURLToPath(new URL('../../../', import.meta.url)) }],
        'json-summary',
      ],
      include: ['dist/compiled/frontend/src/**/*.js'],
      reportsDirectory: './coverage/unit/frontend',
    },
  },
});
