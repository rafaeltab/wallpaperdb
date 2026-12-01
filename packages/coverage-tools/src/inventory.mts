import { z } from "zod";
import { workspaceManifestSchema } from "./json.mjs";
import { resolve } from "node:path";
import { glob, readFile } from "node:fs/promises";
import yaml from "yaml";

export async function coverageWorkspaces(root: string) {
	const { packages } = z
		.object({ packages: z.array(z.string()) })
		.parse(
			yaml.parse(await readFile(resolve(root, "pnpm-workspace.yaml"), "utf8")),
		);
	const manifests = new Set(["package.json"]);
	for await (const path of glob(
		packages.map((pattern) => `${pattern}/package.json`),
		{ cwd: root },
	))
		manifests.add(path);

	const workspaces = [];
	for (const path of [...manifests].sort()) {
		const directory =
			path === "package.json" ? "." : path.slice(0, -"/package.json".length);
		const manifest = workspaceManifestSchema.parse(
			JSON.parse(await readFile(resolve(root, path), "utf8")),
		);
		const tasks = ["unit", "integration"].filter(
			(tier) => manifest.scripts?.[`test:${tier}`],
		);
		if (!tasks.length) continue;
		const name = directory === "." ? "//" : manifest.name;
		if (!name) throw new Error(`Missing workspace name in ${path}`);
		const reports =
			directory === "." || directory === "infra"
				? []
				: tasks.flatMap((tier) => {
						const output = `${directory}/coverage/${tier}`;
						return directory === "apps/factory"
							? [output, `${output}/frontend`]
							: [output];
					});
		workspaces.push({ directory, name, reports, tasks });
	}
	return workspaces;
}
