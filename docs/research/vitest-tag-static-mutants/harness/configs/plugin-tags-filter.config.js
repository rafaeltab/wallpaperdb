// A Vitest plugin that sets the resolved `tagsFilter` on the root and every project
// after configuration resolution (`configureVitest` hook).
import { defineConfig } from 'vitest/config';
import { tags } from '../vitest.config.js';

const filter = ['scope/capability'];

export default defineConfig({
  plugins: [
    {
      name: 'mutation-tags-filter',
      configureVitest({ vitest }) {
        vitest.config.tagsFilter = filter;
        for (const project of vitest.projects) project.config.tagsFilter = filter;
      },
    },
  ],
  test: { include: ['test/**/*.test.js'], tags },
});
