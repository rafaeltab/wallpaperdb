import { defineNativeConfig } from "@wallpaperdb/vitest-config";

// One project; package scripts select unit and integration tests by glossary tag (TESTING_GLOSSARY.md).
export default defineNativeConfig(
  {
    test: {
      name: "connections",
      globals: true,
      environment: "node",
      include: ["dist/test/**/*.test.js"],
      testTimeout: 120000, // Integration tests reach Testcontainers infrastructure
      hookTimeout: 120000, // Integration suites start their containers in beforeAll
      coverage: {
        enabled: true,
        autoAttachSubprocess: true,
        provider: "v8",
        include: ["dist/src/**/*.js"],
        exclude: ["dist/src/**/*.test.js", "dist/test/**/*.js"],
        reportsDirectory: "./coverage/all",
      },
    },
  },
  { docker: true }
);
