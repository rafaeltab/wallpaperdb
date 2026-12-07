// `test.tagsFilter` plus an untagged file with collection-time code (test-collection/).
import { defineConfig } from 'vitest/config';
import { tags } from '../vitest.config.js';

export default defineConfig({
  test: {
    include: ['test/**/*.test.js', 'test-collection/**/*.test.js'],
    tags,
    tagsFilter: ['scope/capability'],
  },
});
