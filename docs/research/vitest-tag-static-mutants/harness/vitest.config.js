// Baseline: every test, no filter. Shared by the per-configuration files in configs/.
import { defineConfig } from 'vitest/config';

export const tags = [{ name: 'scope/capability' }, { name: 'scope/detail' }];

export default defineConfig({
  test: { include: ['test/**/*.test.js'], tags },
});
