import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { coverageWorkspaces } from "../src/inventory.mjs";
import { repositoryRoot } from "../src/repository-root.mjs";

test("the root coverage task depends on every maintained unit and integration task", async () => {
	const root = repositoryRoot();
	const workspaces = await coverageWorkspaces(root);
	const turbo = JSON.parse(await readFile(resolve(root, "turbo.json"), "utf8"));
	const tests = turbo.tasks["//#coverage"].dependsOn.filter((task: string) =>
		task.includes("#test:"),
	);
	expect(tests.sort()).toEqual(
		workspaces
			.flatMap(({ name, tasks }) => tasks.map((task) => `${name}#test:${task}`))
			.sort(),
	);
});
