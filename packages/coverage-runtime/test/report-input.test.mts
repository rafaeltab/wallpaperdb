import { expect, test } from "vitest";
import { reportInput } from "../dist/report-input.mjs";
import { resolve } from "node:path";

const root = resolve("/repository");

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
