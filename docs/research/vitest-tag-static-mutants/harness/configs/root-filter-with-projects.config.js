// `tagsFilter` at the root while tests are declared in `test.projects`: is it inherited?
import { defineConfig } from 'vitest/config';
import { tags } from '../vitest.config.js';

export default defineConfig({
  test: {
    tags,
    tagsFilter: ['scope/capability'],
    projects: [{ test: { name: 'all', include: ['test/**/*.test.js'], tags } }],
  },
});
