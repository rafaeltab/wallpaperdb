/** Where a service's source and tests are compiled for mutation testing (ADR 0016). */
export const mutationOutput = "dist/mutation";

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
	`${mutationOutput}/${source.replace(sourceExtension, (_, extension: string) => compiledExtensions[extension])}`;
