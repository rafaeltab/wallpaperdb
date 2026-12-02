import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
	test: {
		name: "repository-integration",
		include: ["test/integration/**/*.test.ts"],
		fileParallelism: false,
		maxWorkers: 1,
	},
});
