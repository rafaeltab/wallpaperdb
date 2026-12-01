import type { FileCoverageData } from "istanbul-lib-coverage";
import { z } from "zod";
import {
	normalizeVitestCoverage,
	validateFileCoverage,
} from "./coverage-validation.js";

// Validate a normalized copy and keep the original serialized Vitest ranges.
const rawFile = z.custom<FileCoverageData>((value: unknown) => {
	try {
		const copy: unknown = structuredClone(value);
		normalizeVitestCoverage(copy);
		validateFileCoverage(copy);
		return true;
	} catch {
		return false;
	}
}, "Invalid raw coverage file");
export const reportSchema = z.record(rawFile);
export const workspaceManifestSchema = z.object({
	name: z.string().optional(),
	scripts: z.record(z.string()).optional(),
});
