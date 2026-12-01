import { defineBaseConfig } from "@wallpaperdb/vitest-config";

export default defineBaseConfig({
  test: {
    include: ["test/**/*.test.ts"],
    coverage: {
      include: ["src/**/*.ts", "specs/journey-helpers.ts"],
      reportsDirectory: "coverage/unit",
    },
  },
});
