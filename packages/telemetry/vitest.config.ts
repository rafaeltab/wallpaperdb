import { defineNativeConfig } from "@wallpaperdb/vitest-config";

// One project; package scripts select unit and integration tests by glossary tag (TESTING_GLOSSARY.md).
export default defineNativeConfig({
  test: {
    name: "telemetry",
    globals: true,
    environment: "node",
    include: ["dist/test/**/*.test.js"],
    testTimeout: 10000,
    hookTimeout: 10000,
    coverage: {
      enabled: true,
      autoAttachSubprocess: true,
      provider: "v8",
      include: ["dist/src/**/*.js"],
      exclude: ["dist/src/**/*.test.js", "dist/test/**/*.js"],
      reportsDirectory: "./coverage/all",
    },
  },
});
