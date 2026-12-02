import { expect, test } from "vitest";
import { reportInput } from "../dist/report-input.mjs";
import { resolve } from "node:path";

const root = resolve("/repository");

test("coverage input returns validated locations without changing the source report", () => {
	const path = "src/index.ts";
	const source = {
		path,
		statementMap: {
			0: { start: { line: 1, column: 0 }, end: { line: 1, column: null } },
		},
		s: { 0: 2 },
		fnMap: {},
		f: {},
		branchMap: {},
		b: {},
	};
	const file = reportInput({ [path]: source }, root)[resolve(root, path)];
	expect(file.statementMap[0].end.column).toBe(Number.MAX_SAFE_INTEGER);
	expect(file.s).toEqual({ 0: 2 });
	expect(source.statementMap[0].end.column).toBeNull();
});

test.each(["../outside.ts", "/repository/absolute.ts"])(
	"coverage input rejects nonportable path %s",
	(path) => {
		const file = {
			path,
			statementMap: {},
			s: {},
			fnMap: {},
			f: {},
			branchMap: {},
			b: {},
		};
		expect(() => reportInput({ [path]: file }, root)).toThrow(
			/repository-relative coverage path/,
		);
	},
);
