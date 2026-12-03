import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("native mutation tests resolve TypeScript source imports in a Vitest worker thread", () => {
	const root = mkdtempSync(join(tmpdir(), "mutation-source-loader-"));
	try {
		symlinkSync(
			fileURLToPath(new URL("../node_modules", import.meta.url)),
			join(root, "node_modules"),
		);
		writeFileSync(join(root, "package.json"), '{"type":"module"}');
		writeFileSync(join(root, "source.ts"), "export const result = 42;\n");
		writeFileSync(
			join(root, "source.test.ts"),
			`import { expect, test } from "vitest";
import { result } from "./source.js";
test("loads instrumentable source", () => expect(result).toBe(42));
`,
		);
		writeFileSync(
			join(root, "vitest.config.mjs"),
			`import { defineNativeConfig } from "@wallpaperdb/vitest-config";
export default defineNativeConfig({}, { source: true });
`,
		);
		const vitest = fileURLToPath(
			new URL("../vitest.mjs", import.meta.resolve("vitest")),
		);
		const result = spawnSync(
			process.execPath,
			[
				vitest,
				"run",
				"--pool=threads",
				"--maxWorkers=1",
				"--no-file-parallelism",
			],
			{ cwd: root, encoding: "utf8", timeout: 15_000 },
		);
		expect(result.status, result.stderr).toBe(0);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
});
