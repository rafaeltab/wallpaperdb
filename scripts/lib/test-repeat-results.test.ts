import { describe, expect, test } from "vitest";
import {
	classifyRun,
	groupFailures,
	requiredCleanRuns,
	splitArguments,
	testNamePattern,
	verdict,
	wilsonLowerBound,
} from "./test-repeat-results.ts";
import { functionalDetailTests } from "../test-tags.ts";

const report = (
	...tests: { title: string; status: string; failureMessages?: string[] }[]
) =>
	JSON.stringify({
		testResults: [
			{
				assertionResults: tests.map((reported) => ({
					ancestorTitles: ["suite"],
					...reported,
				})),
			},
		],
	});

describe("test-repeat statistics", functionalDetailTests, () => {
	// Published Wilson score intervals at 95%, e.g. 1 of 10 is (0.0179, 0.4042).
	test.each([
		[1, 10, 0.0179],
		[5, 10, 0.2366],
		[10, 10, 0.7225],
		[0, 10, 0],
	])(
		"puts the Wilson 95%% lower bound of %i in %i at %f",
		(hits, runs, bound) => {
			expect(wilsonLowerBound(hits, runs)).toBeCloseTo(bound, 4);
		},
	);

	// 0.5^8 = 0.0039 and 0.5^7 = 0.0078, so 8 runs are the first below 0.005.
	test.each([
		[0.5, 8],
		[0.1, 51],
		[0.05, 104],
		[0.01, 528],
	])("needs clean runs to rule out a failure rate of %f: %i", (rate, runs) => {
		expect(requiredCleanRuns(rate)).toBe(runs);
	});
});

describe("test-repeat arguments", functionalDetailTests, () => {
	test.each([
		[`a.test.ts -t "keeps two"`, ["a.test.ts", "-t", "keeps two"]],
		[`-t 'costs $5  "net"'`, ["-t", `costs $5  "net"`]],
		[`-t "costs \\$5 \\(net\\)"`, ["-t", "costs \\$5 \\(net\\)"]],
		[`-t "says \\"hi\\""`, ["-t", `says "hi"`]],
		[`-t="a b"  c`, ["-t=a b", "c"]],
		[`-t "$HOME $(date) \`id\`"`, ["-t", "$HOME $(date) `id`"]],
	])("splits %s without expanding it", (text, words) => {
		expect(splitArguments(text)).toEqual(words);
	});

	test("rejects an unclosed quote", () => {
		expect(() => splitArguments(`a -t "b`)).toThrow(/quote/);
	});

	test.each([
		[["a", "-t", "x y"]],
		[["-t=x y"]],
		[["--testNamePattern", "x y"]],
		[["--testNamePattern=x y"]],
	])("finds the test name in %j", (words) => {
		expect(testNamePattern(words)).toEqual(/x y/);
	});

	test("finds no test name when none is given", () => {
		expect(testNamePattern(["a.test.ts"])).toBeUndefined();
	});
});

describe("test-repeat run classification", functionalDetailTests, () => {
	const passed = { title: "one", status: "passed" };
	const skipped = { title: "two", status: "skipped" };

	test("passes when every selected test passed", () => {
		expect(classifyRun(report(passed), 0)).toEqual({
			kind: "passed",
			tests: ["suite > one"],
		});
	});

	test("ignores tests the name filter left out", () => {
		expect(classifyRun(report(passed, skipped), 0, /^suite > one$/)).toEqual({
			kind: "passed",
			tests: ["suite > one"],
		});
	});

	test("fails with each failed test and its first error", () => {
		const failed = {
			title: "two",
			status: "failed",
			failureMessages: ["Error: boom\n    at x.ts:1:1"],
		};
		expect(classifyRun(report(passed, failed), 1)).toEqual({
			kind: "failed",
			tests: ["suite > one", "suite > two"],
			failures: [{ test: "suite > two", error: "Error: boom" }],
		});
	});

	test.each([
		["a crash without a report", undefined, 1, undefined, /without a report/],
		["a truncated report", '{"testResults":[', 1, undefined, /unreadable/],
		["an unknown report", "{}", 0, undefined, /unreadable/],
		["no tests", report(), 1, undefined, /no selected test ran/i],
		["a name typo", report(passed), 0, /oen/, /no selected test ran/i],
		["only skipped tests", report(skipped), 0, undefined, /suite > two/],
		["a skipped test", report(passed, skipped), 0, undefined, /suite > two/],
		["a skipped match", report(passed, skipped), 0, /suite/, /suite > two/],
		["a crash after passing", report(passed), 1, undefined, /exited with 1/],
	])("marks %s INVALID", (_, text, exitCode, pattern, reason) => {
		expect(classifyRun(text, exitCode, pattern)).toEqual({
			kind: "invalid",
			reason: expect.stringMatching(reason),
		});
	});
});

describe("test-repeat failure groups", functionalDetailTests, () => {
	test("groups the same error across runs despite changing numbers and ids", () => {
		const groups = groupFailures([
			{ log: "1.log", failures: [{ test: "a", error: "timed out in 5003ms" }] },
			{
				log: "2.log",
				failures: [
					{ test: "a", error: "timed out in 5011ms" },
					{ test: "b", error: "timed out in 5011ms" },
				],
			},
			{
				log: "3.log",
				failures: [
					{
						test: "a",
						error: "no row 0f8fad5b-d9cb-469f-a165-70867728950e",
					},
				],
			},
			{
				log: "4.log",
				failures: [
					{
						test: "a",
						error: "no row 7c9e6679-7425-40de-944b-e07fc1f90ae7",
					},
				],
			},
		]);

		expect(groups).toEqual([
			{ test: "a", error: "timed out in 5003ms", runs: 2, log: "1.log" },
			{
				test: "a",
				error: "no row 0f8fad5b-d9cb-469f-a165-70867728950e",
				runs: 2,
				log: "3.log",
			},
			{ test: "b", error: "timed out in 5011ms", runs: 1, log: "2.log" },
		]);
	});
});

describe("test-repeat verdict", functionalDetailTests, () => {
	const side = (failed: number, runs: number) => ({ failed, runs });

	test("passes a repeat without failures", () => {
		expect(verdict(side(0, 10))).toMatchObject({ result: "PASSED" });
	});

	test("fails a repeat with a failure and gives the runs a fix needs", () => {
		// The lower bound of 1 in 10 is 0.0179: ln(0.005) / ln(1 - 0.0179) = 293.7.
		expect(verdict(side(1, 10))).toEqual({
			result: "FAILED",
			reason: expect.stringContaining("294 clean runs"),
		});
	});

	test("proves a fix once it has enough clean runs", () => {
		// The lower bound of 5 in 10 is 0.2366: ln(0.005) / ln(1 - 0.2366) = 19.6.
		expect(verdict(side(0, 20), side(5, 10))).toMatchObject({
			result: "PROVEN",
		});
	});

	test("proves nothing with one clean run too few", () => {
		expect(verdict(side(0, 19), side(5, 10))).toEqual({
			result: "NOT PROVEN",
			reason: expect.stringContaining("asks for 20"),
		});
	});

	test("proves nothing when the base never failed", () => {
		expect(verdict(side(0, 500), side(0, 500))).toMatchObject({
			result: "NOT PROVEN",
		});
	});

	test("fails when the current checkout still fails", () => {
		expect(verdict(side(1, 500), side(250, 500))).toMatchObject({
			result: "FAILED",
		});
	});
});
