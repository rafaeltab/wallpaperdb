import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
	test: {
		name: "repository-integration",
		include: ["test/integration/**/*.test.ts"],
		testTimeout: 30_000,
		fileParallelism: false,
		maxWorkers: 1,
	},
});
