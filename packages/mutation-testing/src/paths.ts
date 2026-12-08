/** Where a service's compiled source and tests live (ADR 0016). */
export const compiledOutput = "dist/compiled";

/** The extension each TypeScript source extension compiles to. */
export const compiledExtensions = { ts: ".js", mts: ".mjs" } as const;

/** The compiled file for a TypeScript source file. */
export const compiledFile = (source: string) =>
	`${compiledOutput}/${source.replace(
		/\.(m?ts)$/,
		(_, extension: keyof typeof compiledExtensions) =>
			compiledExtensions[extension],
	)}`;
