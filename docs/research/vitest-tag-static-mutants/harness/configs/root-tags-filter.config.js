// `test.tagsFilter` in the root Vitest config file.
import { defineConfig } from 'vitest/config';
import { tags } from '../vitest.config.js';

export default defineConfig({
  test: { include: ['test/**/*.test.js'], tags, tagsFilter: ['scope/capability'] },
});
