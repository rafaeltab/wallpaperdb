import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
	test: {
		include: ["test/**/*.test.ts"],
		testTimeout: 30_000,
		coverage: {
			enabled: true,
			provider: "v8",
			include: ["src/**/*.ts"],
			reportsDirectory: "coverage/all",
		},
	},
});
