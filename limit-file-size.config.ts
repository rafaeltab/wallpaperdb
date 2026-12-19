import type { Config } from "./packages/limit-file-size/src/index.ts";

export default {
	maxCharacters: 20_000,
	files: [
		"**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,md,mdx,css,sh,py}",
		"!packages/istanbul-lib-coverage/**",
		"!**/{node_modules,dist,build,coverage,vendor,third_party,generated,__generated__,__snapshots__,drizzle,migrations}/**",
		"!**/*.{gen,generated}.*",
		"!**/*.d.{ts,mts,cts}",
	],
} satisfies Config;
