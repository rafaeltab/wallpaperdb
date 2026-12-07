import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig(
	{ test: { include: ["test/fixtures/policy/*.spec.mjs"] } },
	{ testTags: true },
);
