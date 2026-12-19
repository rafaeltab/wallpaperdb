import { defineNativeConfig } from "@wallpaperdb/vitest-config";

export default defineNativeConfig({
	test: {
		include: ["test/**/*.test.ts"],
		coverage: {
			enabled: true,
			provider: "v8",
			// Command tests run the executable as a separate Node process.
			autoAttachSubprocess: true,
			include: ["src/**/*.ts"],
			reportsDirectory: "coverage/all",
		},
	},
});
