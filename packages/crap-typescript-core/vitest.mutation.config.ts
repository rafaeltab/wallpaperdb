import { defineNativeConfig } from "@wallpaperdb/vitest-config";
import { configuration as complete } from "./vitest.config.ts";

export default defineNativeConfig(
  {
    ...complete,
    test: {
      ...complete.test,
      coverage: { enabled: false },
      include: ["test/**/*.test.ts"],
      env: {
        CRAP_TYPESCRIPT_COMMAND_TIMEOUT_MS: "300000",
      },
    },
  },
  { source: true },
);
