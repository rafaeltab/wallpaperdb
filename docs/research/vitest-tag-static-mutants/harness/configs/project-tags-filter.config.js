// `tagsFilter` inside an inline `test.projects` entry.
import { defineConfig } from 'vitest/config';
import { tags } from '../vitest.config.js';

export default defineConfig({
  test: {
    tags,
    projects: [
      {
        test: {
          name: 'capability',
          include: ['test/**/*.test.js'],
          tags,
          tagsFilter: ['scope/capability'],
        },
      },
    ],
  },
});
