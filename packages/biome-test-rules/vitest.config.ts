import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
	test: {
		include: ["test/**/*.test.ts"],
		fileParallelism: false,
		maxWorkers: 1,
		testTimeout: 120_000,
		coverage: {
			provider: "v8",
			include: ["src/**/*.ts"],
			reportsDirectory: "coverage/unit",
		},
	},
});
