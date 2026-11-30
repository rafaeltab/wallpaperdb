import { defineBaseConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineBaseConfig({
  ...configuration,
  test: {
    experimental: { viteModuleRunner: false, nodeLoader: false },
    ...configuration.test,
    name: 'factory-integration',
    include: ['dist/compiled/test/**/*.integration.test.js'],
  },
});
