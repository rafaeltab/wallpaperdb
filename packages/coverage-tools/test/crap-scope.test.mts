import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type TestContext } from "vitest";
import { fileURLToPath } from "node:url";
import { commandTests } from "./helpers/tags.mts";

// Coverage payloads can omit positions or carry null columns before normalization.
type FixturePosition = { line?: number; column?: number | null };
type FixtureSpan = { start: FixturePosition; end: FixturePosition };
type CorruptibleCoverage = {
	statementMap: { 0: FixtureSpan };
	s: { 0: number };
	fnMap: Record<
		number,
		{ name: string; decl: FixtureSpan; loc: FixtureSpan; line: number }
	>;
	f: Record<number, number>;
	branchMap: Record<
		number,
		{ type: string; loc: FixtureSpan; locations: FixtureSpan[] }
	>;
	b: Record<number, number[]>;
};

const repository = fileURLToPath(new URL("../", import.meta.url));

function fixture(t: TestContext & object, extension: "ts" | "mts" = "ts") {
	// The analyzer core normalizes report keys to lower case on every platform.
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "crap-scope-Case-"));
	fs.writeFileSync(
		path.join(root, "package.json"),
		JSON.stringify({ name: "@wallpaperdb/fixture", type: "module" }),
	);
	t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	const workspace = path.join(root, "apps/wallpaper");
	const report = path.join(workspace, "coverage/unit/coverage-final.json");
	fs.mkdirSync(path.dirname(report), { recursive: true });
	fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");
	fs.mkdirSync(path.join(root, "packages/dependency/src"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "packages/dependency/src/index.ts"),
		"export const value = 1;\n",
	);
	const sourcePath = `apps/wallpaper/src/index.${extension}`;
	fs.mkdirSync(path.dirname(path.join(root, sourcePath)), { recursive: true });
	const span = { start: { line: 1, column: 0 }, end: { line: 1, column: 40 } };
	const coverage = (
		source: string | NodeJS.ArrayBufferView<ArrayBufferLike>,
		data: object,
		destination = report,
	) => {
		fs.writeFileSync(path.join(root, sourcePath), source);
		fs.mkdirSync(path.dirname(destination), { recursive: true });
		fs.writeFileSync(
			destination,
			JSON.stringify({
				[sourcePath]: { ...data, path: sourcePath },
				"packages/dependency/src/index.ts": {
					path: "packages/dependency/src/index.ts",
					s: { 0: 1 },
					statementMap: { 0: span },
					f: {},
					fnMap: {},
					b: {},
					branchMap: {},
				},
			}),
		);
	};
	coverage("export function identity() { return 1; }\n", {
		statementMap: { 0: span },
		s: { 0: 1 },
		branchMap: {},
		b: {},
		fnMap: { 0: { name: "identity", decl: span, loc: span, line: 1 } },
		f: { 0: 1 },
	});
	const options = {
		cwd: workspace,
		encoding: "utf8" as const,
		timeout: 30_000,
	};
	const merge = (...inputs: string[]) =>
		spawnSync(
			process.execPath,
			[
				path.join(repository, "bin/coverage.mjs"),
				"coverage/workspace",
				...inputs,
			],
			options,
		);
	const run = (mode = "report", threshold: string | number = "") => {
		const result = merge(report);
		if (result.status !== 0) return result;
		return spawnSync(
			process.execPath,
			[path.join(repository, "bin/crap.mjs"), mode],
			{
				...options,
				env: { ...process.env, CRAP_THRESHOLD: String(threshold) },
			},
		);
	};
	return { coverage, merge, report, run, workspace };
}

test(
	"the merger reads only the given reports and requires every input",
	commandTests,
	(t) => {
		const { merge, report, workspace } = fixture(t);
		const integration = path.join(
			workspace,
			"coverage/integration/coverage-final.json",
		);
		const e2e = path.join(workspace, "coverage/e2e/coverage-final.json");
		for (const pathToReport of [integration, e2e]) {
			fs.mkdirSync(path.dirname(pathToReport), { recursive: true });
			fs.copyFileSync(report, pathToReport);
		}
		const result = merge(report, integration);
		expect(result.status, result.stderr).toBe(0);
		const combined = JSON.parse(
			fs.readFileSync(
				path.join(workspace, "coverage/workspace/coverage-final.json"),
				"utf8",
			),
		);
		expect(combined["apps/wallpaper/src/index.ts"].s).toEqual({ 0: 2 });
		fs.rmSync(integration);
		const missing = merge(report, integration);
		expect(missing.status).toBe(1);
		expect(missing.stderr).toContain(integration);
	},
);

test(
	"the merger combines shifted ranges for the same source callback",
	commandTests,
	(t) => {
		const { coverage, merge, report, workspace } = fixture(t);
		const integration = path.join(
			workspace,
			"coverage/integration/coverage-final.json",
		);
		const source = [
			"export function mount() {",
			"  useEffect(() => {",
			"    register();",
			"    return () => cleanup();",
			"  }, []);",
			"}",
			"",
		].join("\n");
		const span = (
			startLine: number,
			startColumn: number,
			endLine: number,
			endColumn: number,
		) => ({
			start: { line: startLine, column: startColumn },
			end: { line: endLine, column: endColumn },
		});
		const shared = {
			statementMap: { 0: span(3, 4, 3, 15) },
			s: { 0: 1 },
			branchMap: {},
			b: {},
		};
		const mount = {
			name: "mount",
			decl: span(1, 16, 1, 21),
			loc: span(1, 24, 6, 1),
			line: 1,
		};
		const cleanup = {
			name: "(anonymous_2)",
			decl: span(4, 11, 4, 12),
			loc: span(4, 17, 4, 26),
			line: 4,
		};
		// The native and browser maps agree on the declaration start but
		// place the body boundaries at different finite columns.
		coverage(source, {
			...shared,
			fnMap: {
				0: mount,
				1: {
					name: "(anonymous_1)",
					decl: span(2, 12, 2, 15),
					loc: span(2, 17, 5, 3),
					line: 2,
				},
				2: cleanup,
			},
			f: { 0: 357, 1: 137, 2: 0 },
		});
		coverage(
			source,
			{
				...shared,
				fnMap: {
					0: mount,
					1: {
						name: "(anonymous_1)",
						decl: span(2, 12, 2, 18),
						loc: span(2, 18, 5, 5),
						line: 2,
					},
					2: cleanup,
				},
				f: { 0: 25, 1: 8, 2: 0 },
			},
			integration,
		);

		const result = merge(report, integration);
		expect(result.status, result.stderr).toBe(0);
		const combined = JSON.parse(
			fs.readFileSync(
				path.join(workspace, "coverage/workspace/coverage-final.json"),
				"utf8",
			),
		);
		const output: {
			fnMap: Record<string, { decl: { start: { line: number } } }>;
			f: Record<string, number>;
		} = combined["apps/wallpaper/src/index.ts"];
		const hitsOnLine = (line: number) =>
			Object.entries(output.fnMap)
				.filter(([, fn]) => fn.decl.start.line === line)
				.map(([id]) => output.f[id]);

		expect(hitsOnLine(1)).toEqual([382]);
		expect(hitsOnLine(4)).toEqual([0]);
		expect(hitsOnLine(2)).toEqual([145]);
	},
);

test(
	"workspace CRAP scores owned code while coverage preserves dependency hits",
	commandTests,
	(t) => {
		const project = fixture(t);
		const result = project.run();
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/apps\/wallpaper\/src\/index.ts/);
		expect(result.stdout).not.toMatch(/packages\/dependency/);
		const merged = JSON.parse(
			fs.readFileSync(
				path.join(project.workspace, "coverage/workspace/coverage-final.json"),
				"utf8",
			),
		);
		expect(merged["packages/dependency/src/index.ts"].s).toEqual({ 0: 1 });
	},
);

test(
	"Vitest 5 line-end columns and implicit else locations preserve uncovered decisions",
	commandTests,
	(t) => {
		const project = fixture(t);
		const line = (start: number, end = start) => ({
			start: { line: start, column: 0 },
			end: { line: end, column: null },
		});
		const declaration = line(1, 9);
		const statementMap: Record<number, ReturnType<typeof line>> = {
			0: declaration,
		};
		const hits: Record<number, number> = { 0: 1 };
		const branchMap: Record<
			number,
			{
				type: string;
				line: number;
				loc: ReturnType<typeof line>;
				locations: FixtureSpan[];
			}
		> = {};
		const branches: Record<number, number[]> = {};
		for (let index = 1; index <= 7; index++) {
			statementMap[index] = line(index + 1);
			hits[index] = 0;
			if (index <= 6) {
				branchMap[index] = {
					type: "if",
					line: index + 1,
					loc: line(index + 1),
					locations: [line(index + 1), { start: {}, end: {} }],
				};
				branches[index] = [0, 0];
			}
		}
		project.coverage(
			[
				"export const choose = (value: number) => {",
				...Array.from(
					{ length: 6 },
					(_, index) => `  if (value === ${index + 1}) return ${index + 1};`,
				),
				"  return 0;",
				"};",
			].join("\n"),
			{
				statementMap,
				s: hits,
				branchMap,
				b: branches,
				fnMap: {
					0: { name: "choose", decl: line(1), loc: declaration, line: 1 },
				},
				f: { 0: 0 },
			},
		);
		const result = project.run();
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/56\.000\t7\t0\.00%\t.*\tchoose/);
	},
);

test(
	"an uncovered implicit else still reduces otherwise complete function coverage",
	commandTests,
	(t) => {
		const project = fixture(t);
		const line = (number: number) => ({
			start: { line: number, column: 0 },
			end: { line: number, column: null },
		});
		const body = {
			start: { line: 1, column: 0 },
			end: { line: 4, column: null },
		};
		project.coverage(
			"export function identity(value: number) {\n  if (value) return 1;\n  return 0;\n}\n",
			{
				statementMap: { 0: body, 1: line(2), 2: line(3) },
				s: { 0: 1, 1: 1, 2: 1 },
				fnMap: { 0: { name: "identity", decl: line(1), loc: body, line: 1 } },
				f: { 0: 1 },
				branchMap: {
					0: {
						type: "if",
						line: 2,
						loc: line(2),
						locations: [line(2), { start: {}, end: {} }],
					},
				},
				b: { 0: [1, 0] },
			},
		);
		const result = project.run();
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/2\.500\t2\t50\.00%\t.*\tidentity/);
	},
);

test(
	"an uncalled wrapped callback fails threshold 30 and passes equality at 56",
	commandTests,
	(t) => {
		const project = fixture(t);
		const line = (start: number, end = start) => ({
			start: { line: start, column: 0 },
			end: { line: end, column: null },
		});
		const declaration = line(1, 9);
		const statementMap: Record<number, ReturnType<typeof line>> = {
			0: declaration,
		};
		const s: Record<number, number> = { 0: 1 };
		const branchMap: Record<
			number,
			{
				type: string;
				line: number;
				loc: ReturnType<typeof line>;
				locations: FixtureSpan[];
			}
		> = {};
		const b: Record<number, number[]> = {};
		for (let index = 1; index <= 7; index++) {
			statementMap[index] = line(index + 1);
			s[index] = 0;
			if (index <= 6) {
				branchMap[index] = {
					type: "if",
					line: index + 1,
					loc: line(index + 1),
					locations: [line(index + 1), { start: {}, end: {} }],
				};
				b[index] = [0, 0];
			}
		}
		project.coverage(
			[
				"export const choose = wrap((value: number) => {",
				...Array.from(
					{ length: 6 },
					(_, index) => `  if (value === ${index + 1}) return ${index + 1};`,
				),
				"  return 0;",
				"});",
			].join("\n"),
			{
				statementMap,
				s,
				branchMap,
				b,
				fnMap: {
					0: {
						name: "(anonymous_0)",
						decl: line(1),
						loc: declaration,
						line: 1,
					},
				},
				f: { 0: 0 },
			},
		);
		const failure = project.run("check", 30);
		expect(failure.status, failure.stderr).toBe(1);
		expect(failure.stdout).toMatch(
			/56\.000\t7\t0\.00%\tapps\/wallpaper\/src\/index.ts:1\t/,
		);
		expect(failure.stderr).toMatch(/1 of 1 functions exceed 30/);
		expect(failure.stderr).not.toMatch(/rounding/);

		const equality = project.run("check", 56);
		expect(equality.status, equality.stderr).toBe(0);
		expect(equality.stdout).toBe("");
		expect(equality.stderr).toMatch(/0 of 1 functions exceed 56/);
	},
);

test(
	"a failed check guides only near misses toward lowering CRAP further",
	commandTests,
	(t) => {
		const project = fixture(t);
		const line = (number: number) => ({
			start: { line: number, column: 0 },
			end: { line: number, column: 40 },
		});
		// Two uncovered functions score 2; a half-covered function scores 1.125.
		project.coverage(
			[
				"export function first() { return 1; }",
				"export function second() { return 2; }",
				"export function third() {",
				"  const value = 3;",
				"  return value;",
				"}",
			].join("\n"),
			{
				statementMap: { 0: line(1), 1: line(2), 2: line(4), 3: line(5) },
				s: { 0: 0, 1: 0, 2: 1, 3: 0 },
				branchMap: {},
				b: {},
				fnMap: {
					0: { name: "first", decl: line(1), loc: line(1), line: 1 },
					1: { name: "second", decl: line(2), loc: line(2), line: 2 },
					2: {
						name: "third",
						decl: line(3),
						loc: { start: line(3).start, end: line(6).end },
						line: 3,
					},
				},
				f: { 0: 0, 1: 0, 2: 1 },
			},
		);
		const mixed = project.run("check", 1.1);
		expect(mixed.status, mixed.stderr).toBe(1);
		expect(mixed.stderr).toMatch(/3 of 3 functions exceed 1\.1\./);
		expect(mixed.stderr).toMatch(
			/1 function exceeds 1\.1 by less than 0\.1\..*rounding.*lower its CRAP further/s,
		);

		const plural = project.run("check", 1.95);
		expect(plural.status, plural.stderr).toBe(1);
		expect(plural.stderr).toMatch(
			/2 functions exceed 1\.95 by less than 0\.1\..*lower their CRAP further/s,
		);

		const clear = project.run("check", 1.5);
		expect(clear.status, clear.stderr).toBe(1);
		expect(clear.stderr).toMatch(/2 of 3 functions exceed 1\.5\./);
		expect(clear.stderr).not.toMatch(/by less than/);
	},
);

for (const [name, corrupt] of [
	[
		"negative column",
		(data: CorruptibleCoverage) => {
			data.statementMap[0].end.column = -1;
		},
	],
	[
		"null start column",
		(data: CorruptibleCoverage) => {
			data.statementMap[0].start.column = null;
		},
	],
	[
		"missing end column",
		(data: CorruptibleCoverage) => {
			delete data.statementMap[0].end.column;
		},
	],
	[
		"negative counter",
		(data: CorruptibleCoverage) => {
			data.s[0] = -1;
		},
	],
	[
		"missing branch locations",
		(data: CorruptibleCoverage) => {
			data.branchMap[0] = {
				type: "if",
				loc: data.statementMap[0],
				locations: [
					{ start: {}, end: {} },
					{ start: {}, end: {} },
				],
			};
			data.b[0] = [1, 0];
		},
	],
] as const) {
	test(`Vitest normalization still rejects ${name}`, commandTests, (t) => {
		const project = fixture(t);
		const span = () => ({
			start: { line: 1, column: 0 },
			end: { line: 1, column: 40 },
		});
		const data: CorruptibleCoverage = {
			statementMap: { 0: span() },
			s: { 0: 1 },
			fnMap: { 0: { name: "identity", decl: span(), loc: span(), line: 1 } },
			f: { 0: 1 },
			branchMap: {},
			b: {},
		};
		corrupt(data);
		project.coverage("export function identity() { return 1; }", data);
		const result = project.run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/Invalid raw coverage file/);
	});
}

test(
	"scoped CRAP includes maintained .mts source functions",
	commandTests,
	(t) => {
		const project = fixture(t, "mts");
		project.coverage("export function identity() { return 1; }\n", {
			statementMap: {
				0: { start: { line: 1, column: 29 }, end: { line: 1, column: 38 } },
			},
			s: { 0: 1 },
			branchMap: {},
			b: {},
			fnMap: {
				0: {
					name: "identity",
					line: 1,
					decl: {
						start: { line: 1, column: 16 },
						end: { line: 1, column: 24 },
					},
					loc: { start: { line: 1, column: 27 }, end: { line: 1, column: 40 } },
				},
			},
			f: { 0: 1 },
		});
		const result = project.run();
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/apps\/wallpaper\/src\/index\.mts:1/);
		expect(result.stdout).toMatch(/100\.00%/);
	},
);

test(
	"the complexity check fails without coverage on exactly the functions full coverage cannot save",
	commandTests,
	(t) => {
		const { complexity, write } = complexityFixture(t);
		write(
			"apps/scored/src/index.ts",
			branchy("atLimit", 3),
			branchy("over", 4),
		);
		write("apps/scored/src/index.generated.ts", branchy("generated", 9));
		write("apps/scored/test/index.ts", branchy("testHelper", 9));
		write("apps/unscored/src/index.ts", branchy("unscored", 9));

		const failure = complexity(3);
		expect(failure.status, failure.stderr).toBe(1);
		expect(failure.stdout).toBe(
			"Complexity\tLocation\tFunction\n4\tapps/scored/src/index.ts:2\tover\n",
		);
		expect(failure.stderr).toMatch(/1 of 2 functions exceed 3\b/);

		const equality = complexity(4);
		expect(equality.status, equality.stderr).toBe(0);
		expect(equality.stdout).toBe("");
		expect(equality.stderr).toMatch(/0 of 2 functions exceed 4\b/);
	},
);

test(
	"the complexity check requires an explicit threshold",
	commandTests,
	(t) => {
		const { complexity, write } = complexityFixture(t);
		write("apps/scored/src/index.ts", branchy("simple", 1));
		const result = complexity("");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/an explicit threshold is required/);
	},
);

test(
	"the complexity check scores the same functions of real source files as the CRAP report",
	commandTests,
	(t) => {
		const project = fixture(t);
		fs.writeFileSync(
			path.join(project.workspace, "../../pnpm-workspace.yaml"),
			"packages: [apps/*]\n",
		);
		fs.writeFileSync(
			path.join(project.workspace, "package.json"),
			JSON.stringify({
				name: "wallpaper",
				scripts: { "check-crap": "wallpaperdb-crap check" },
			}),
		);
		fs.cpSync(
			path.join(repository, "src"),
			path.join(project.workspace, "src"),
			{ recursive: true },
		);
		const functions = (output: string, columns: number[]) =>
			output
				.trim()
				.split("\n")
				.slice(1)
				.map((row) => columns.map((column) => row.split("\t")[column]))
				.sort();

		const report = project.run("report");
		expect(report.status, report.stderr).toBe(0);
		const complexity = project.run("complexity", 0);
		expect(complexity.status, complexity.stderr).toBe(1);
		expect(complexity.stdout).toContain("src/crap.mts");
		expect(functions(complexity.stdout, [0, 1, 2])).toEqual(
			functions(report.stdout, [1, 3, 4]),
		);
	},
);

function branchy(name: string, complexity: number) {
	const decisions = Array.from(
		{ length: complexity - 1 },
		(_, index) => `if (value === ${index}) return ${index};`,
	);
	return `export function ${name}(value: number) { ${decisions.join(" ")} return -1; }`;
}

function complexityFixture(t: TestContext & object) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "crap-complexity-"));
	t.onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
	const write = (file: string, ...lines: string[]) => {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), `${lines.join("\n")}\n`);
	};
	write("pnpm-workspace.yaml", "packages: [apps/*]");
	write(
		"apps/scored/package.json",
		JSON.stringify({
			name: "scored",
			scripts: { "check-crap": "wallpaperdb-crap check" },
		}),
	);
	write(
		"apps/unscored/package.json",
		JSON.stringify({
			name: "unscored",
			scripts: { coverage: "wallpaperdb-coverage" },
		}),
	);
	const complexity = (threshold: string | number) =>
		spawnSync(
			process.execPath,
			[path.join(repository, "bin/crap.mjs"), "complexity"],
			{
				cwd: root,
				encoding: "utf8",
				timeout: 30_000,
				env: { ...process.env, CRAP_THRESHOLD: String(threshold) },
			},
		);
	return { complexity, write };
}
