import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
  test: {
    name: "core:unit",
    globals: true,
    environment: "node",
    include: ["dist/test/**/*.test.js"],
    exclude: ["dist/test/integration/**/*.test.js"],
    testTimeout: 30000, // 30s for unit tests (no containers)
    hookTimeout: 30000, // 30s for setup/teardown
    coverage: {
      enabled: true,
      autoAttachSubprocess: true,
      provider: "v8",
      include: ["dist/src/**/*.js"],
      exclude: ["dist/src/**/*.test.js", "dist/test/**/*.js"],
      reportsDirectory: "./coverage/unit",
    },
  },
});
