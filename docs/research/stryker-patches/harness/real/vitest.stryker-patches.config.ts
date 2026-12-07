// Copied into apps/user by run-real.mjs. Capability selection through Vitest's tag filter (never
// Stryker testFiles), on the compiled output, with the unit-mutation environment.
import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';
import mutation from './vitest.mutation.config.ts';

export default defineNativeConfig({
  test: {
    ...configuration.test,
    name: 'user-capability',
    include: ['dist/compiled/test/**/*.unit.test.js'],
    coverage: { enabled: false },
    env: mutation.test?.env,
    tags: [{ name: 'scope/capability' }],
    tagsFilter: ['scope/capability'],
  },
});
