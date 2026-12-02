import type { ViteUserConfig } from 'vitest/config';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';

const instrumentationTests = ['dist/compiled/test/instrumentation/**/*.integration.test.js'];

export const configuration = {
  test: {
    name: 'ingestor',
    environment: 'node',
    testTimeout: 60000,
    hookTimeout: 60000,
    pool: 'threads',
    maxWorkers: 2,
    projects: [
      {
        extends: true,
        test: { name: 'ingestor-unit', include: ['dist/compiled/test/**/*.unit.test.js'] },
      },
      {
        extends: true,
        test: {
          name: 'ingestor-integration',
          include: ['dist/compiled/test/**/*.integration.test.js'],
          exclude: instrumentationTests,
        },
      },
      {
        extends: true,
        test: {
          name: 'ingestor-instrumentation',
          include: instrumentationTests,
          // Each outage case owns a container; retain serial cases on local Docker hosts.
          maxConcurrency: process.env.GITHUB_ACTIONS === 'true' ? 2 : 1,
          // OpenTelemetry SDK module patches outlive exporter shutdown.
          pool: 'forks',
          isolate: true,
        },
      },
    ],
    coverage: {
      enabled: true,
      autoAttachSubprocess: true,
      provider: 'v8',
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/all',
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration);
