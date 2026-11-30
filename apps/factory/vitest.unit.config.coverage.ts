import { defineBaseConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineBaseConfig({
  ...configuration,
  test: {
    experimental: { viteModuleRunner: false, nodeLoader: false },
    ...configuration.test,
    name: 'factory-unit',
    include: ['dist/compiled/test/**/*.unit.test.js'],
    coverage: {
      autoAttachSubprocess: true,
      ...configuration.test.coverage,
      include: ['dist/compiled/src/**/*.{js,mjs}'],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/unit',
    },
  },
});
