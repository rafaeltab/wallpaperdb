import { reportSchema } from "./json.mjs";
import assert from "node:assert/strict";
import { relative, resolve, isAbsolute } from "node:path";

export function reportInput(input: unknown, root: string, workspace: string) {
	const raw = reportSchema.parse(input);
	const workspaceRoot = resolve(root, workspace);
	for (const [path, file] of Object.entries(raw)) {
		assert.equal(file.path, path, "Coverage key/path mismatch");
		const local = relative(workspaceRoot, path);
		assert.ok(
			local && !local.startsWith("..") && !isAbsolute(local),
			`Coverage path is outside its workspace: ${path}`,
		);
	}
	return raw;
}
