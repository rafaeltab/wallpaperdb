import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FunctionMapping } from "@wallpaperdb/istanbul-lib-coverage";
import { expect, test, type TestContext } from "vitest";
import { reconcileFunctionRanges } from "../dist/reconcile-functions.mjs";
// classification/uncertain: detail/unit — every test here reads and writes temp files on the real filesystem, which the glossary lists as infrastructure; is driven-adapter/integration the better fit?
import { functionalDetailTests } from "./helpers/tags.mts";

const source = "consume(() => {\n  run();\n}, []);\n";
const previousLoc = {
	start: { line: 1, column: 13 },
	end: { line: 3, column: 1 },
};
const incomingLoc = {
	start: { line: 1, column: 14 },
	end: { line: 3, column: 3 },
};
const canonicalLoc = { start: incomingLoc.start, end: previousLoc.end };

function mapping(loc: FunctionMapping["loc"]): FunctionMapping {
	return {
		name: "(anonymous_0)",
		decl: { start: { line: 1, column: 8 }, end: { line: 1, column: 11 } },
		line: 1,
		loc,
	};
}

async function fixture(t: TestContext, contents?: string) {
	const directory = await mkdtemp(join(tmpdir(), "reconcile-functions-"));
	t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const path = join(directory, "callback.ts");
	if (contents !== undefined) await writeFile(path, contents);
	const previous = { path, fnMap: { effect: mapping(previousLoc) } };
	const incoming = { path, fnMap: { effect: mapping(incomingLoc) } };
	return { previous, incoming };
}

test.for([
	{ name: "missing", contents: undefined },
	{ name: "unparseable", contents: "const = ;" },
	{ name: "without the declaration", contents: "run();" },
])(
	"preserves reported ranges when source is $name",
	functionalDetailTests,
	async ({ contents }, t) => {
		const { previous, incoming } = await fixture(t, contents);

		await reconcileFunctionRanges(previous, incoming);

		expect(previous.fnMap.effect.loc).toEqual(previousLoc);
		expect(incoming.fnMap.effect.loc).toEqual(incomingLoc);
	},
);

test.for(["previous", "incoming"] as const)(
	"preserves distinct entries when the %s report already uses the source body range",
	functionalDetailTests,
	async (side, t) => {
		const reports = await fixture(t, source);
		const occupied = {
			...reports[side],
			fnMap: {
				...reports[side].fnMap,
				other: {
					...mapping(canonicalLoc),
					decl: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
				},
			},
		};

		await reconcileFunctionRanges(
			side === "previous" ? occupied : reports.previous,
			side === "incoming" ? occupied : reports.incoming,
		);

		expect(reports.previous.fnMap.effect.loc).toEqual(previousLoc);
		expect(reports.incoming.fnMap.effect.loc).toEqual(incomingLoc);
		expect(occupied.fnMap.other.loc).toEqual(canonicalLoc);
	},
);

test(
	"preserves competing entries with the same declaration",
	functionalDetailTests,
	async (t) => {
		const { previous, incoming } = await fixture(t, source);
		const competing = {
			...incoming,
			fnMap: { ...incoming.fnMap, other: mapping(canonicalLoc) },
		};

		await reconcileFunctionRanges(previous, competing);

		expect(previous.fnMap.effect.loc).toEqual(previousLoc);
		expect(competing.fnMap.effect.loc).toEqual(incomingLoc);
		expect(competing.fnMap.other.loc).toEqual(canonicalLoc);
	},
);

test.for([
	{ start: { line: 1, column: 12 }, end: incomingLoc.end },
	{ start: { line: 1, column: 15 }, end: incomingLoc.end },
	{ start: { line: 2, column: 14 }, end: incomingLoc.end },
	{ start: incomingLoc.start, end: { line: 2, column: 3 } },
	{ start: incomingLoc.start, end: { line: 3, column: 0 } },
	{ start: incomingLoc.start, end: { line: 3, column: 4 } },
])(
	"preserves an incompatible body range %#",
	functionalDetailTests,
	async (shiftedLoc, t) => {
		const { previous, incoming } = await fixture(t, source);
		incoming.fnMap.effect.loc = shiftedLoc;

		await reconcileFunctionRanges(previous, incoming);

		expect(previous.fnMap.effect.loc).toEqual(previousLoc);
		expect(incoming.fnMap.effect.loc).toEqual(shiftedLoc);
	},
);

test.for(["previous", "incoming"] as const)(
	"leaves all-files placeholders on the %s side alone",
	functionalDetailTests,
	async (side, t) => {
		const reports = await fixture(t, source);
		await reconcileFunctionRanges(
			{ ...reports.previous, all: side === "previous" },
			{ ...reports.incoming, all: side === "incoming" },
		);

		expect(reports.previous.fnMap.effect.loc).toEqual(previousLoc);
		expect(reports.incoming.fnMap.effect.loc).toEqual(incomingLoc);
	},
);
