import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      include: ["src/**/*.ts", "specs/journey-helpers.ts"],
      reportsDirectory: "coverage/unit",
    },
  },
});
