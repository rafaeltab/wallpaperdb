import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig(
  {
    test: {
      name: "profile-markdown",
      globals: true,
      environment: "node",
      include: ["test/**/*.test.ts"],
      testTimeout: 10000,
      hookTimeout: 10000,
    },
  },
  { source: true }
);
