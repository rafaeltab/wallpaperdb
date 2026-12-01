import { expect, test } from "vitest";
import { reportInput } from "../dist/report-input.mjs";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
test("coverage input rejects paths from the retired generated mock directory", async () => {
	const root = await mkdtemp(resolve(tmpdir(), "coverage-mock-"));
	const directory = resolve(root, ".coverage-runtime/native-sources-test");
	const path = resolve(directory, `${"a".repeat(64)}.js`);
	try {
		await mkdir(directory, { recursive: true });
		await writeFile(path, "export const value = 1;\n");
		const input = {
			[path]: {
				path,
				statementMap: {},
				s: {},
				fnMap: {},
				f: {},
				branchMap: {},
				b: {},
			},
		};
		expect(() => reportInput(input, root, "packages/test")).toThrow(
			/Coverage path is outside its workspace/,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
