import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
	test: {
		include: ["scripts/**/*.test.ts"],
		fileParallelism: false,
		maxWorkers: 1,
		testTimeout: 120_000,
		hookTimeout: 30_000,
		// Workers and CLI subprocesses must execute the same Node-stripped source.

		coverage: {
			enabled: true,
			include: ["scripts/*.{ts,mts}", "scripts/lib/**/*.{ts,mts}"],
			exclude: ["scripts/**/*.test.ts"],
			reportsDirectory: "scripts/coverage/unit",
			autoAttachSubprocess: true,
		},
	},
});
