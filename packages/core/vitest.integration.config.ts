import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
  test: {
    name: "core:integration",
    globals: true,
    environment: "node",
    include: ["dist/test/integration/**/*.test.js"],
    testTimeout: 120000, // 120s for Testcontainers startup
    hookTimeout: 120000, // 120s for setup/teardown with containers
    coverage: {
      enabled: true,
      autoAttachSubprocess: true,
      provider: "v8",
      include: ["dist/src/**/*.js"],
      exclude: ["dist/src/**/*.test.js", "dist/test/**/*.js"],
      reportsDirectory: "./coverage/integration",
    },
  },
});
