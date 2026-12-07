import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig({
  test: {
    name: 'react-muuri-unit',
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./dist/test/setup.js'],
    include: ['dist/test/**/*.test.js'],
    testTimeout: 10000,
    hookTimeout: 10000,
    coverage: {
      enabled: true,
      provider: 'v8',
      include: ['dist/src/**/*.js'],
      reportsDirectory: './coverage/unit/node',
    },
  },
});
