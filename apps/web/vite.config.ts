import tailwindcss from '@tailwindcss/vite';
import { TanStackRouterVite } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';

// https://vite.dev/config/
export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? '/',
  plugins: [
    TanStackRouterVite({ addExtensions: true }), // Auto-generates route tree
    react(),
    tailwindcss(),
  ],
  server: {
    port: 3005,
    host: true, // Needed inside Docker
    allowedHosts: ['zerotwo', 'zerotwo.bun-shiner.ts.net', 'wallpaperdb-http.test'],
  },
  resolve: {
    alias: {
      '#src': path.resolve(__dirname, './src'),
    },
  },
});
