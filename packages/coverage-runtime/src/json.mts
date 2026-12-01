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
export const sourceIdentitiesSchema = z.record(z.string());
export const tierSchema = z.object({
	id: z.string(),
	workspace: z.string(),
	coverage: z.boolean(),
	runtime: z.string(),
	script: z.string(),
	config: z.string(),
	args: z.array(z.string()),
	containers: z.boolean(),
});
export const inventorySchema = z.object({
	workspaces: z.array(z.object({ directory: z.string(), name: z.string() })),
	tiers: z.array(tierSchema),
});
export const receiptSchema = z.object({
	identity: z.string(),
	id: z.string(),
	revision: z.string(),
	coverage: z.boolean(),
	passed: z.boolean(),
	workspace: z.string(),
	sourceHashes: sourceIdentitiesSchema,
	raw: reportSchema.nullable(),
	rawHash: z.string(),
});
export const selectionSchema = z.object({
	originalCoverage: z
		.object({
			reportsDirectory: z.string().optional(),
			include: z.array(z.string()).optional(),
			exclude: z.array(z.string()).optional(),
		})
		.optional(),
});
export async function readJson(path: string): Promise<unknown> {
	const { readFile } = await import("node:fs/promises");
	return JSON.parse(await readFile(path, "utf8"));
}
export const workspaceManifestSchema = z.object({
	name: z.string().optional(),
	scripts: z.record(z.string()).optional(),
});
