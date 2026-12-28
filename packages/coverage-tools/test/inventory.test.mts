import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { workspacesWithScript } from "../dist/inventory.mjs";
import { functionalDetailTests } from "./helpers/tags.mts";

// classification/uncertain: detail/unit — reads and writes temp files on the real filesystem, which the glossary lists as infrastructure; is driven-adapter/integration the better fit?
test(
	"only non-root workspaces with the requested script are selected",
	functionalDetailTests,
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "coverage-inventory-"));
		t.onTestFinished(() => rm(root, { recursive: true, force: true }));
		await writeFile(
			join(root, "pnpm-workspace.yaml"),
			"packages: [apps/*, infra]\n",
		);
		for (const [directory, name, scripts] of [
			[".", "repository", { coverage: "merge --workspaces" }],
			["apps/test-only", "test-only", { "test:unit": "vitest run" }],
			["infra", "infra", { coverage: "merge report.json" }],
		] as const) {
			await mkdir(join(root, directory), { recursive: true });
			await writeFile(
				join(root, directory, "package.json"),
				JSON.stringify({ name, scripts }),
			);
		}
		expect(await workspacesWithScript(root, "coverage")).toEqual([
			{ directory: "infra", name: "infra" },
		]);
	},
);
