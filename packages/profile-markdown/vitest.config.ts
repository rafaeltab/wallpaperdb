import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
  test: {
    name: "profile-markdown",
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
      reportsDirectory: "./coverage/unit",
    },
  },
});
