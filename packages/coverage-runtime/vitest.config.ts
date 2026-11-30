import { defineBaseConfig } from "@wallpaperdb/vitest-config";
export default defineBaseConfig({
	test: {
		include: ["test/**/*.test.mts"],
		fileParallelism: false,
		maxWorkers: 1,
		testTimeout: 120_000,
		coverage: {
			autoAttachSubprocess: true,
			include: ["src/**/*.mts", "src/**/*.ts", "dist/run-tier.mjs"],
			// The launcher only runs as a compiled child. Its map names the source.
			exclude: ["src/run-tier.mts"],
			reportsDirectory: "coverage/unit",
		},
	},
});
