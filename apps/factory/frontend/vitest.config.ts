import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';

// Projects differ only in environment; package scripts select tests by TESTING_GLOSSARY.md tags.
const availableCores = availableParallelism();

export default defineNativeConfig(
  {
    test: {
      name: 'factory-frontend',
      projects: [
        {
          extends: true,
          test: {
            name: 'factory-frontend-node',
            environment: 'node',
            include: ['dist/compiled/frontend/test/**/*.test.js'],
            exclude: ['dist/compiled/frontend/test/**/*.dom.test.js'],
            // Browser tests share Vite servers and browser processes.
            testTimeout: 30000,
            maxWorkers: availableCores === 4 ? 3 : Math.min(2, availableCores),
            // Projects with different worker limits run as separate groups.
            sequence: { groupOrder: 0 },
          },
        },
        {
          extends: true,
          test: {
            name: 'factory-frontend-dom',
            environment: 'jsdom',
            setupFiles: ['dist/compiled/frontend/test/dependency-link-worker.setup.js'],
            include: ['dist/compiled/frontend/test/**/*.dom.test.js'],
            sequence: { groupOrder: 1 },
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
        reportsDirectory: './coverage/all/frontend',
      },
    },
    // Playwright Chromium integration tests share the docker slot to avoid Linux veth ERR_NETWORK_CHANGED.
  },
  { docker: true }
);
