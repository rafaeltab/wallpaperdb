import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig(
  {
    test: {
      name: "events",
      globals: true,
      environment: "node",
      include: ["test/**/*.test.ts"],
      // The public contract test imports this package's own export.
      execArgv: ["--conditions=workspace-source"],
      testTimeout: 10000,
      hookTimeout: 10000,
    },
  },
  { source: true }
);
