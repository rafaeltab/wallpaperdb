import { defineNativeConfig } from "@wallpaperdb/vitest-config";
import type { ViteUserConfig } from "vitest/config";

export const configuration = {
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
      reportsDirectory: "./coverage/all",
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration);
