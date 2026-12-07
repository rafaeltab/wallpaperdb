import { defineNativeConfig } from "@wallpaperdb/vitest-config";
import { configuration as unit } from "./vitest.config.ts";

export default defineNativeConfig(
  {
    ...unit,
    test: {
      ...unit.test,
      coverage: { enabled: false },
      include: ["test/**/*.test.ts"],
      env: {
        CRAP_TYPESCRIPT_COMMAND_TIMEOUT_MS: "300000",
      },
    },
  },
  { source: true },
);
