import { z } from "zod";
import { workspaceManifestSchema } from "./json.mjs";
import { dirname, resolve } from "node:path";
import { glob, readFile } from "node:fs/promises";
import yaml from "yaml";

/** Non-root workspaces whose package.json has the given script, like a Turbo run of that task. */
export async function workspacesWithScript(root: string, script: string) {
	const { packages } = z
		.object({ packages: z.array(z.string()) })
		.parse(
			yaml.parse(await readFile(resolve(root, "pnpm-workspace.yaml"), "utf8")),
		);
	const manifests = new Set<string>();
	for await (const path of glob(
		packages.map((pattern) => `${pattern}/package.json`),
		{ cwd: root },
	))
		manifests.add(path);

	const workspaces = [];
	for (const path of [...manifests].sort()) {
		const directory = dirname(path);
		if (directory === ".") continue;
		const manifest = workspaceManifestSchema.parse(
			JSON.parse(await readFile(resolve(root, path), "utf8")),
		);
		if (!manifest.scripts?.[script]) continue;
		if (!manifest.name) throw new Error(`Missing workspace name in ${path}`);
		workspaces.push({ directory, name: manifest.name });
	}
	return workspaces;
}
