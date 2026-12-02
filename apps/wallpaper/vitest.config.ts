import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig(
  {
    test: {
      name: 'wallpaper',
      globals: true,
      environment: 'node',
      include: ['test/**/*.test.ts'],
      exclude: ['test/**/*.integration.test.ts'],
      testTimeout: 30000,
      hookTimeout: 60000,
      maxConcurrency: 5,
      maxWorkers: 5,
      coverage: {
        provider: 'v8',
        include: ['src/**/*.ts', 'src/**/*.mts'],
        exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/*.d.mts'],
        reportsDirectory: './coverage/unit',
      },
    },
  },
  { source: true }
);
