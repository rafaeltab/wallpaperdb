import { inventorySchema } from "./json.mjs";
import { repositoryRoot } from "./repository-root.mjs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beginAttempt } from "./artifacts.mjs";

const root = repositoryRoot();
const evidenceRoot =
	process.env.WALLPAPERDB_COVERAGE_REPO_OUTPUT_ROOT ||
	resolve(repositoryRoot(), ".coverage-runtime/evidence");
const { tiers } = inventorySchema.parse(
	JSON.parse(await readFile(`${evidenceRoot}/matrix.json`, "utf8")),
);
const id = process.argv[2];
const row = tiers.find((tier) => tier.id === id);
if (!row) throw new Error("Select a configured Vitest tier");
const cwd = resolve(root, row.runtime);
const config = resolve(cwd, row.config);
const mode = "candidate";
const output = beginAttempt(resolve(evidenceRoot, "runs", id, mode), root, {
	id,
	mode,
	config,
	sourceConfig: config,
});
Object.assign(process.env, {
	WALLPAPERDB_COVERAGE_REPO_ROOT: root,
	WALLPAPERDB_COVERAGE_REPO_CONFIG: config,
	WALLPAPERDB_COVERAGE_REPO_OUTPUT: output,
});
const require = createRequire(resolve(cwd, "package.json"));
const cli = resolve(
	dirname(require.resolve("vitest/package.json")),
	"vitest.mjs",
);
// Make's command-line selectors belong to this launcher, not the nested
// Make contracts exercised by the tests. Preserve normal flags and lease env.
process.env.MAKEFLAGS = (process.env.MAKEFLAGS || "").split(" -- ")[0];
delete process.env.MAKEOVERRIDES;
for (const key of ["ARGS", "PACKAGE", "SCRIPT", "CI_WORKSPACE_FILTER"])
	delete process.env[key];
process.chdir(cwd);
process.argv = [
	process.execPath,
	cli,
	"run",
	"--config",
	fileURLToPath(new URL("./vitest.config.mjs", import.meta.url)),
	...row.args.map((arg) =>
		arg.startsWith("--coverage.reportsDirectory=")
			? `--coverage.reportsDirectory=${resolve(output, "coverage")}`
			: arg,
	),
];
await import(pathToFileURL(cli).href);
