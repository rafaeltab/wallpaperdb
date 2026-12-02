import type { ViteUserConfig } from 'vitest/config';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export const configuration = {
  test: {
    name: 'user',
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 60000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    maxWorkers: 5,
    coverage: {
      provider: 'v8',
      autoAttachSubprocess: true,
      include: ['src/**/*.ts', 'src/**/*.mts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/*.d.mts'],
      reportsDirectory: './coverage/integration',
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration);
