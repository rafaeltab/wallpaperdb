import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
  test: {
    name: "istanbul-lib-coverage",
    include: ["dist/test/**/*.test.js"],
  },
});
