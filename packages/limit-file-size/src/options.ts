import { LimitFileSizeError } from "./error.ts";

export interface Limits {
	/** The most characters (Unicode code points) a file may have. */
	readonly maxCharacters?: number;
	/** The most lines a file may have. */
	readonly maxLines?: number;
}

interface UncheckedOptions extends Limits {
	readonly root?: unknown;
	readonly files?: unknown;
}

/** Throws a `LimitFileSizeError` naming the first invalid option. */
export function validateOptions(options: UncheckedOptions) {
	for (const name of ["maxCharacters", "maxLines"] as const) {
		const limit: unknown = options[name];
		if (
			limit !== undefined &&
			!(Number.isSafeInteger(limit) && Number(limit) >= 0)
		) {
			fail(
				`${name} must be a non-negative integer, got ${JSON.stringify(limit)}`,
			);
		}
	}
	if (options.maxCharacters === undefined && options.maxLines === undefined) {
		fail("Set maxCharacters, maxLines or both");
	}
	const { files, root } = options;
	if (
		files !== undefined &&
		!(Array.isArray(files) && files.every((file) => typeof file === "string"))
	) {
		fail("files must be an array of pattern strings");
	}
	if (root !== undefined && typeof root !== "string") {
		fail("root must be a path string");
	}
}

function fail(message: string): never {
	throw new LimitFileSizeError(message);
}
