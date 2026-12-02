import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig(
  {
    test: {
      name: 'wallpaper-integration',
      globals: true,
      environment: 'node',
      include: ['test/**/*.integration.test.ts'],
      testTimeout: 30000,
      hookTimeout: 60000,
      maxConcurrency: 1,
      coverage: {
        provider: 'v8',
        include: ['src/**/*.ts', 'src/**/*.mts'],
        exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/*.d.mts'],
        reportsDirectory: './coverage/integration',
      },
    },
  },
  { source: true }
);
