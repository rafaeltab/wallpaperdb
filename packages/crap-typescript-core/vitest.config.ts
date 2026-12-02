import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
  test: {
    name: "crap-typescript-core",
    environment: "node",
    include: ["dist/compiled/test/**/*.test.js"],
    fileParallelism: false,
    maxWorkers: 1,
    coverage: {
      enabled: true,
      provider: "v8",
      include: ["dist/compiled/src/**/*.js"],
      reportsDirectory: "./coverage/unit",
    },
  },
});
