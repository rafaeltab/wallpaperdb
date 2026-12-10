import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
    coverage: {
      enabled: true,
      include: ["src/**/*.ts", "specs/journey-helpers.ts"],
      reportsDirectory: "coverage/unit",
    },
  },
});
