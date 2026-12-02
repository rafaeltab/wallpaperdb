import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig({
  ...configuration,
  test: {
    ...configuration.test,
    name: 'user-unit',
    include: ['dist/compiled/test/**/*.unit.test.js'],
    coverage: {
      ...configuration.test.coverage,
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/unit',
    },
  },
});
