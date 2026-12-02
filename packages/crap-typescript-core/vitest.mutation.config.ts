import { defineNativeConfig } from "@wallpaperdb/vitest-config";
import { mergeConfig } from "vitest/config";
import unit from "./vitest.config.ts";

export default defineNativeConfig(
  mergeConfig(unit, {
    test: {
      include: ["test/**/*.test.ts"],
      env: {
        CRAP_TYPESCRIPT_COMMAND_TIMEOUT_MS: "300000",
      },
    },
  }),
  { source: true },
);
