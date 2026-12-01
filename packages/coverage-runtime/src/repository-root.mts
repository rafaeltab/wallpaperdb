import { resolve } from "node:path";
export function repositoryRoot(): string {
	const root = process.env.WALLPAPERDB_COVERAGE_REPO_ROOT;
	if (!root) throw new Error("Explicit coverage repository root required");
	return resolve(root);
}
