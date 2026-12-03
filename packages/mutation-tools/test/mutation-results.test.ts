import { expect, test } from "vitest";
import { combineStages, mergeReports } from "../src/lib/mutation-results.ts";
import type { Mutant, MutationReport } from "../src/lib/mutation-types.ts";

const sourceFile = "src/index.ts";
const testFile = "test/index.test.ts";
const location = { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } };

function report(
	status: string,
	testName: string,
	extra: Partial<Mutant> = {},
): MutationReport {
	return {
		schemaVersion: "1.0",
		files: {
			[sourceFile]: {
				source: "true",
				mutants: [
					{
						id: "0",
						mutatorName: "BooleanLiteral",
						replacement: "false",
						location,
						status,
						...extra,
					},
				],
			},
		},
		testFiles: {
			[testFile]: { source: testName, tests: [{ id: "0", name: testName }] },
		},
	};
}

test("a pending snapshot cannot replace completed evidence or its test metadata", () => {
	const killed = report("Killed", "previous test", {
		coveredBy: ["0"],
		killedBy: ["0"],
	});
	const pending = report("Pending", "edited test");
	const result = mergeReports([killed, pending]);
	const [mutant] = result.files[sourceFile].mutants;
	const [matchedTest] = result.testFiles[testFile].tests;
	expect(matchedTest.name).toBe("previous test");
	expect(mutant).toMatchObject({
		status: "Killed",
		coveredBy: [matchedTest.id],
		killedBy: [matchedTest.id],
	});
	expect(matchedTest.id).not.toBe("0");
});

test("test references are resolved within each snapshot and conflicting evidence persists", () => {
	const killed = report("Killed", "kill test", { killedBy: ["0"] });
	const survived = report("Survived", "survival test", {
		coveredBy: ["0"],
		testsCompleted: 1,
	});
	const conflicting = mergeReports([killed, survived]);
	const result = mergeReports([
		conflicting,
		report("Killed", "kill test", { killedBy: ["0"] }),
	]);
	expect(result.files[sourceFile].mutants).toEqual([
		expect.objectContaining({
			status: "RuntimeError",
			conflictingStatuses: ["Killed", "Survived"],
			killedBy: [],
		}),
	]);
});

test("a completed result with a test id absent from its report cannot be reused", () => {
	const result = mergeReports([
		report("Killed", "test", { killedBy: ["missing"] }),
	]);
	expect(result.files[sourceFile].mutants).toEqual([
		expect.objectContaining({
			status: "RuntimeError",
			killedBy: [],
			coveredBy: [],
		}),
	]);
});

test.each([
	["Killed", "Survived", true, "Killed", "skipped-unit-kill"],
	["Survived", "NoCoverage", true, "Survived", "NoCoverage"],
	["Survived", "Ignored", true, "Pending", "Ignored"],
	["Survived", "Killed", false, "Survived", "not-applicable"],
	[undefined, "Killed", true, "Killed", "Killed"],
	[undefined, "Killed", false, "Pending", "not-applicable"],
] as const)(
	"combines unit %s and integration %s with applicability %s",
	(unit, integration, applicable, status, integrationStage) => {
		const results = combineStages(
			unit === undefined ? undefined : report(unit, "unit test"),
			report(integration, "integration test"),
			() => applicable,
		);
		expect(results).toEqual([
			expect.objectContaining({
				status,
				stages: {
					unit: unit ?? "not-applicable",
					integration: integrationStage,
				},
			}),
		]);
	},
);
