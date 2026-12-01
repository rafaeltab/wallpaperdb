import { reportSchema } from "./json.mjs";
import assert from "node:assert/strict";
import { relative, resolve, isAbsolute, sep } from "node:path";

export function reportInput(input: unknown, root: string, workspace: string) {
	const raw = reportSchema.parse(input);
	const workspaceRoot = resolve(root, workspace);
	const paths = new Set<string>();
	return Object.fromEntries(
		Object.entries(raw).map(([key, file]) => {
			assert.equal(file.path, key, "Coverage key/path mismatch");
			const path = resolve(root, key);
			const local = relative(workspaceRoot, path);
			assert.ok(
				local &&
					local !== ".." &&
					!local.startsWith(`..${sep}`) &&
					!isAbsolute(local),
				`Coverage path is outside its workspace: ${path}`,
			);
			assert.ok(!paths.has(path), `Duplicate coverage path: ${path}`);
			paths.add(path);
			return [path, { ...file, path }];
		}),
	);
}
