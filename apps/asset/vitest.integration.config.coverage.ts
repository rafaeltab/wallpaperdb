import { compiledDependencySources, defineBaseConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineBaseConfig({
  ...configuration,
  test: {
    experimental: { viteModuleRunner: false, nodeLoader: false },
    ...configuration.test,
    name: 'asset-integration',
    include: ['dist/compiled/test/**/*.integration.test.js'],
    coverage: {
      autoAttachSubprocess: true,
      ...configuration.test.coverage,
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/integration',
    },
  },
});
