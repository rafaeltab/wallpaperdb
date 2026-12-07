import react from '@vitejs/plugin-react';
import { playwright } from '@vitest/browser-playwright';
import { defineBrowserConfig } from '@wallpaperdb/vitest-config';
import type { BrowserProviderOption } from 'vitest/node';

export default defineBrowserConfig({
  plugins: [react()],
  test: {
    name: 'react-muuri-browser',
    globals: true,
    setupFiles: ['./test/setup.ts'],
    include: ['test/hooks/useGrid.test.tsx'],
    testTimeout: 10000,
    hookTimeout: 10000,
    browser: {
      enabled: true,
      headless: true,
      // pnpm peer variants give the provider and Vitest separate private server types.
      provider: playwright() as unknown as BrowserProviderOption,
      instances: [{ browser: 'chromium' }],
    },
    coverage: {
      enabled: true,
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      reportsDirectory: './coverage/unit/browser',
    },
  },
});
