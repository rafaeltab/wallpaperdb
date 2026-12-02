import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig({
  ...configuration,
  test: {
    ...configuration.test,
    name: 'user-integration',
    include: ['dist/compiled/test/**/*.integration.test.js'],
    coverage: {
      ...configuration.test.coverage,
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
    },
  },
});
