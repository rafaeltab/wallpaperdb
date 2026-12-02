import { loadEnv } from 'vite';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configDefaults } from 'vitest/config';

// Tests run in Node by default; .dom.test.ts(x) opts into browser setup.
const domTests = ['dist/compiled/test/**/*.dom.test.js'];

export default defineNativeConfig({
  test: {
    name: 'web',
    globals: true,
    env: loadEnv('test', process.cwd(), 'VITE_'),
    testTimeout: 10000,
    hookTimeout: 10000,
    projects: [
      {
        extends: true,
        test: {
          name: 'web-node',
          environment: 'node',
          include: ['dist/compiled/test/**/*.test.js', 'dist/compiled/src/**/*.test.js'],
          exclude: [...configDefaults.exclude, ...domTests],
        },
      },
      {
        extends: true,
        test: {
          name: 'web-dom',
          environment: 'jsdom',
          include: domTests,
          setupFiles: ['./dist/compiled/test/setup.js'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      allowExternal: true,
      include: [
        'dist/compiled/src/**/*.js',
        '**/packages/react-muuri/dist/src/**/*.js',
        '**/packages/profile-markdown/dist/src/**/*.js',
      ],
      exclude: ['**/*.test.js', '**/routeTree.gen.js'],
      reportsDirectory: './coverage/unit',
    },
  },
});
