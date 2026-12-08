/** Where a service's compiled source and tests live (ADR 0016). */
export const compiledOutput = "dist/compiled";

/** The compiled file esbuild emits for a TypeScript source file. */
export const compiledFile = (source: string) =>
	`${compiledOutput}/${source.replace(/\.(m?)ts$/, ".$1js")}`;
