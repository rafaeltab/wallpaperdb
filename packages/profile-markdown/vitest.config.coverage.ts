import { defineBaseConfig } from "@wallpaperdb/vitest-config";

export default defineBaseConfig({
  test: {
    experimental: { viteModuleRunner: false, nodeLoader: false },
    name: "profile-markdown",
    globals: true,
    environment: "node",
    include: ["dist/test/**/*.test.js"],
    testTimeout: 10000,
    hookTimeout: 10000,
    coverage: {
      autoAttachSubprocess: true,
      provider: "v8",
      include: ["dist/src/**/*.js"],
      exclude: ["dist/src/**/*.test.js", "dist/test/**/*.js"],
      reportsDirectory: "./coverage/unit",
    },
  },
});
