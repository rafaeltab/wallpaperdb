import { defineBaseConfig } from "@wallpaperdb/vitest-config";
import { configuration } from "./vitest.config.js";

export default defineBaseConfig({
	...configuration,
	test: {
		...configuration.test,
		experimental: { viteModuleRunner: false, nodeLoader: false },
		include: ["dist/test/**/*.test.js"],
		coverage: {
			...configuration.test.coverage,
			include: ["dist/src/**/*.js", ...configuration.test.coverage.include],
			excludeAfterRemap: true,
		},
	},
});
