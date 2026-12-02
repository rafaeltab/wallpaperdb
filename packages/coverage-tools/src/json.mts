import { z } from "zod";
import {
	normalizeVitestCoverage,
	validateFileCoverage,
} from "./coverage-validation.js";

const coverageFile = z.unknown().transform((value, context) => {
	try {
		const copy: unknown = structuredClone(value);
		normalizeVitestCoverage(copy);
		validateFileCoverage(copy);
		return copy;
	} catch (error) {
		context.addIssue({
			code: "custom",
			message:
				error instanceof Error
					? `Invalid raw coverage file: ${error.message}`
					: "Invalid raw coverage file",
		});
		return z.NEVER;
	}
});
export const reportSchema = z.record(coverageFile);
export const workspaceManifestSchema = z.object({
	name: z.string().optional(),
	scripts: z.record(z.string()).optional(),
});
