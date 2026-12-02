import type { ViteUserConfig } from 'vitest/config';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import { availableParallelism } from 'node:os';

export const configuration = {
  test: {
    name: 'factory',
    tags: [
      { name: 'flaky', description: 'Temporarily skipped while the linked flake is investigated' },
      { name: 'status/flaky', description: 'Observed inconsistent outcomes' },
      { name: 'status/quarantined', description: 'Temporarily excluded pending repair' },
    ],
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    exclude: ['dist/compiled/test/**/*.e2e.test.js'],
    testTimeout: 60000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    // Adapter contracts also need CPU capacity for Git and protocol subprocesses.
    maxWorkers: Math.max(1, Math.min(5, Math.floor(availableParallelism() / 2))),
    coverage: {
      enabled: true,
      provider: 'v8',
      autoAttachSubprocess: true,
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/all',
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration);
