import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig(
	{ test: { name: "vitest-config", include: ["test/**/*.test.ts"] } },
	{ source: true, testTags: true },
);
