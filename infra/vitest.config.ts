import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
	test: { name: "infra-unit", include: ["nats/init/**/*.test.ts"] },
});
