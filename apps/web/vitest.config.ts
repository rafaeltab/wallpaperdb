import tailwindcss from '@tailwindcss/vite';
import { TanStackRouterVite } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defineWebConfig } from '@wallpaperdb/vitest-config';
import { fileURLToPath } from 'node:url';
import { configDefaults, type ViteUserConfig } from 'vitest/config';

// Tests run in Node by default; .dom.test.ts(x) opts into browser setup.
const domTests = ['test/**/*.dom.test.{ts,tsx}'];

export const configuration = {
  envDir: false,
  plugins: [TanStackRouterVite(), react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: {
    name: 'web',
    globals: true,
    server: {
      // Use the same built dependencies as the other Node suites.
      deps: { external: [/\/packages\/(?:profile-markdown|react-muuri)\/dist\/src\//] },
    },
    testTimeout: 10000,
    hookTimeout: 10000,
    projects: [
      {
        extends: true,
        test: {
          name: 'web-node',
          environment: 'node',
          include: ['test/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, ...domTests],
        },
      },
      {
        extends: true,
        test: {
          name: 'web-dom',
          environment: 'jsdom',
          include: domTests,
          setupFiles: ['./test/setup.ts'],
          env: {
            VITE_BASE_PATH: '/web',
            VITE_CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('clerk.wallpaperdb.invalid$').toString('base64')}`,
          },
        },
      },
    ],
    coverage: {
      enabled: true,
      provider: 'v8',
      // Vitest's Vite runner remaps external packages using transformed code.
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['**/*.test.{ts,tsx}', '**/*.d.ts', '**/routeTree.gen.ts'],
      reportsDirectory: './coverage/unit',
    },
  },
} satisfies ViteUserConfig;

export default defineWebConfig(configuration);
