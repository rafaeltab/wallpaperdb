import { defineNativeConfig } from "@wallpaperdb/vitest-config";
export default defineNativeConfig({
	test: {
		include: ["test/**/*.test.mts"],
		fileParallelism: false,
		maxWorkers: 1,
		testTimeout: 120_000,
		// The merge CLI and Vitest must execute the same compiled modules.

		coverage: {
			autoAttachSubprocess: true,
			include: ["dist/**/*.{mjs,js}"],
			reportsDirectory: "coverage/unit",
		},
	},
});
