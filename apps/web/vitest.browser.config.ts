import { defineBrowserConfig } from '@wallpaperdb/vitest-config';
import { playwright } from '@vitest/browser-playwright';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { delayedImagePlugin } from './test/helpers/delayed-image-server.ts';
import { replaceableImagePlugin } from './test/helpers/replaceable-image-server.ts';

export default defineBrowserConfig({
  plugins: [delayedImagePlugin(), replaceableImagePlugin(), react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  optimizeDeps: {
    include: [
      // Pre-optimize app entries so cold starts do not reload active browser tests.
      'react-dom/client',
      '@tanstack/react-query-devtools',
      '@tanstack/router-devtools',
      '@tanstack/react-router',
      'react-markdown',
      'rehype-sanitize',
      'remark-gfm',
      'graphql-request',
      '@wallpaperdb/react-muuri > muuri',
    ],
  },
  test: {
    name: 'web-browser',
    include: ['test/browser/*.spec.{ts,tsx}'],
    testTimeout: 10000,
    coverage: {
      enabled: true,
      provider: 'v8',
      allowExternal: true,
      include: [
        'src/features/picture-editor/**/*.ts',
        'src/components/profile/**/*.{ts,tsx}',
        'src/components/search-bar.tsx',
        '**/packages/react-muuri/{src,dist/src}/**/*.{ts,tsx,js}',
        '**/packages/profile-markdown/{src,dist/src}/**/*.{ts,js}',
      ],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
      reportsDirectory: './coverage/all/browser',
    },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: 'chromium' }],
    },
  },
});
