import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function workspaceArguments(args: string[]) {
	let root = process.cwd();
	while (!existsSync(join(root, "pnpm-workspace.yaml"))) {
		const parent = dirname(root);
		assert(parent !== root, "No pnpm-workspace.yaml found");
		root = parent;
	}
	if (args[0] === "--workspace") {
		assert(args[1], "Select a workspace directory");
		process.chdir(resolve(root, args[1]));
		return { root, args: args.slice(2) };
	}
	return { root, args };
}
