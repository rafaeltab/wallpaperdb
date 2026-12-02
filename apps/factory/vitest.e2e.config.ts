import { defineNativeConfig } from '@wallpaperdb/vitest-config';
export default defineNativeConfig({
  test: {
    name: 'factory-e2e',
    include: ['dist/compiled/test/**/*.e2e.test.js'],
    testTimeout: 30000,
    maxWorkers: 1,
  },
});
