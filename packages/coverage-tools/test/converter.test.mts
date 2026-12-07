import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { reportSchema } from "../dist/json.mjs";
import { drivenAdapterIntegrationTests } from "./helpers/tags.mts";
const require = createRequire(import.meta.url);
const candidate = pathToFileURL(require.resolve("ast-v8-to-istanbul")).href;
const acorn = pathToFileURL(require.resolve("acorn")).href;
async function measuredSource(code: string, calls: readonly boolean[]) {
	const directory = await mkdtemp(join(tmpdir(), "converter-"));
	const path = join(directory, "source.mjs");
	try {
		await writeFile(path, code);
		// Ordinary Node records the exact source bytes without Vitest transforms.
		execFileSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
import {Session} from 'node:inspector/promises';
import {readFile,writeFile} from 'node:fs/promises';
import {parse} from ${JSON.stringify(acorn)};
import convert from ${JSON.stringify(candidate)};
const url=${JSON.stringify(pathToFileURL(path).href)}, session=new Session();
session.connect();
try {
 await session.post('Profiler.enable');
 await session.post('Profiler.startPreciseCoverage',{callCount:true,detailed:true});
 const module=await import(url);
 for(const call of ${JSON.stringify(calls)}) await module.example(call);
 const raw=await session.post('Profiler.takePreciseCoverage');
 const code=await readFile(new URL(url),'utf8');
 const coverage=raw.result.find(script=>script.url===url);
 if(!coverage) throw new Error('Missing measured source');
 const result=await convert({code,coverage,ast:parse(code,{ecmaVersion:'latest',sourceType:'module'})});
 await writeFile(${JSON.stringify(join(directory, "result.json"))},JSON.stringify(result));
} finally {await session.post('Profiler.stopPreciseCoverage'); session.disconnect();}
`,
			],
			{ env: { ...process.env, NODE_OPTIONS: "" } },
		);
		return reportSchema.parse(
			JSON.parse(await readFile(join(directory, "result.json"), "utf8")),
		)[path];
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

const variants = [
	{
		name: "single await",
		source: `export async function example(flag) {
 const value = await (flag ? Promise.resolve('left') : Promise.resolve('right'));
 if (value === 'right') { await Promise.resolve(); }
}`,
	},
	{
		name: "single delegated yield",
		source: `function* load(value) { yield value; return value; }
function* run(flag) {
 const value = yield* (flag ? load('left') : load('right'));
 if (value === 'right') { yield 'published'; }
}
export function example(flag) { return [...run(flag)]; }`,
	},
] as const;

for (const { name, source } of variants) {
	test.each([
		{ calls: [true], expected: [0, 1] },
		{ calls: [false], expected: [1, 0] },
		{ calls: [true, false], expected: [1, 1] },
		{ calls: [], expected: [0, 0] },
	])(
		`${name} counts the following guard exactly for $calls`,
		drivenAdapterIntegrationTests,
		async ({ calls, expected }) => {
			const file = await measuredSource(source, calls);
			const branch = Object.entries(file.branchMap).find(
				([, entry]) => entry.type === "if",
			);
			if (!branch) throw new Error("Missing measured branch");
			const [branchId, { loc }] = branch;
			const statement = Object.entries(file.statementMap).find(
				([, span]) =>
					span.start.line === loc.start.line &&
					span.start.column === loc.start.column,
			);
			if (!statement) throw new Error("Missing measured guard");
			expect(file.b[branchId]).toStrictEqual(expected);
			expect(file.s[statement[0]]).toBe(calls.length);
		},
	);
}
