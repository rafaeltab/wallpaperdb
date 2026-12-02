import type { ViteUserConfig } from 'vitest/config';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';

const configuration = {
  test: {
    name: 'url-ipv4-resolver',
    globals: true,
    environment: 'node',
    include: ['dist/test/**/*.test.js'],
    testTimeout: 60000, // 60 seconds for testcontainers
    hookTimeout: 60000,
    maxConcurrency: 30,
    coverage: {
      enabled: true,
      provider: 'v8',
      include: ['dist/src/**/*.js', 'src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'test/**/*.ts'],
      excludeAfterRemap: true,
      reportsDirectory: './coverage/unit',
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration);
