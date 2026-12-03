import { expect, test } from "vitest";
import {
	SurvivorShortlist,
	parseSurvivorLimit,
} from "../src/lib/mutation-survivors.ts";

test("the survivor limit is a positive integer scoped to one workspace", () => {
	expect(parseSurvivorLimit("3", ["gateway"])).toBe(3);
	for (const value of ["", "0", "-1", "1.5", "1e2", "9007199254740992"]) {
		expect(() => parseSurvivorLimit(value, ["gateway"])).toThrow(
			"positive integer",
		);
	}
	expect(() => parseSurvivorLimit("3", undefined)).toThrow("one workspace");
	expect(() => parseSurvivorLimit("3", ["gateway", "web"])).toThrow(
		"one workspace",
	);
});

test("the shortlist stops at the first distinct tested survivors", () => {
	const shortlist = new SurvivorShortlist({ limit: 2 });
	const result = { file: "src/policy.ts", testsCompleted: 1 };
	for (const status of ["Killed", "NoCoverage", "Timeout", "RuntimeError"]) {
		expect(shortlist.consider({ ...result, id: status, status })).toBe(false);
	}
	const survivor = { ...result, id: "first", status: "Survived" };
	expect(shortlist.consider({ ...survivor, testsCompleted: 0 })).toBe(false);
	expect(shortlist.consider(survivor)).toBe(false);
	expect(shortlist.consider(survivor)).toBe(false);
	expect(shortlist.consider({ ...survivor, id: "second" })).toBe(true);
	expect(shortlist.consider({ ...survivor, id: "third" })).toBe(false);
	expect(shortlist.ids).toEqual(["first", "second"]);
});

test("unit survivors in integration scope need integration evidence", () => {
	const unit = new SurvivorShortlist({
		limit: 1,
		deferredFiles: ["src/redis.ts"],
	});
	const result = {
		file: "src/redis.ts",
		id: "unit-survivor",
		status: "Survived",
		testsCompleted: 1,
	};
	expect(unit.consider(result)).toBe(false);
	expect(unit.ids).toEqual([]);

	const integration = new SurvivorShortlist({
		limit: 1,
		unitSurvivors: [result.id],
	});
	expect(integration.consider({ ...result, status: "Killed" })).toBe(false);
	expect(
		integration.consider({
			...result,
			id: "uncovered",
			status: "NoCoverage",
			testsCompleted: undefined,
		}),
	).toBe(false);
	expect(
		integration.consider({
			...result,
			status: "NoCoverage",
			testsCompleted: undefined,
		}),
	).toBe(true);
	expect(integration.ids).toEqual([result.id]);
});
