/** Where a service's compiled source and tests live (ADR 0016). */
export const compiledOutput = "dist/compiled";

/** The extension each TypeScript source extension compiles to. */
export const compiledExtensions: Record<string, string> = {
	ts: ".js",
	mts: ".mjs",
};

const sourceExtension = new RegExp(
	`\\.(${Object.keys(compiledExtensions).join("|")})$`,
);

/** The compiled file for a TypeScript source file. */
export const compiledFile = (source: string) =>
	`${compiledOutput}/${source.replace(
		sourceExtension,
		(_, extension: string) => compiledExtensions[extension],
	)}`;
