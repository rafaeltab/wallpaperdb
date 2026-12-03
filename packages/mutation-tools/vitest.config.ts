import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
	test: {
		name: "mutation-tools",
		include: ["test/**/*.test.ts"],
		fileParallelism: false,
		maxWorkers: 1,
		testTimeout: 45_000,
		coverage: {
			enabled: true,
			include: ["src/**/*.ts"],
			reportsDirectory: "coverage/unit",
			autoAttachSubprocess: true,
		},
	},
});
