import { reportSchema } from "./json.mjs";
import assert from "node:assert/strict";
import { relative, resolve, isAbsolute, sep } from "node:path";

export function reportInput(input: unknown, root: string) {
	const raw = reportSchema.parse(input);
	const paths = new Set<string>();
	return Object.fromEntries(
		Object.entries(raw).map(([key, file]) => {
			assert.equal(file.path, key, "Coverage key/path mismatch");
			const path = resolve(root, key);
			const local = relative(root, path);
			assert.ok(
				!isAbsolute(key) &&
					local &&
					local !== ".." &&
					!local.startsWith(`..${sep}`) &&
					!isAbsolute(local),
				`Expected a repository-relative coverage path: ${key}`,
			);
			assert.ok(!paths.has(path), `Duplicate coverage path: ${path}`);
			paths.add(path);
			return [path, { ...file, path }];
		}),
	);
}
