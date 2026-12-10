import { describe, expect, it } from "vitest";
import { functionalDetailTests } from "../test-tags.ts";
import { errorCode, errorMessage, errorPhase, errorStatus } from "./errors.ts";

describe("caught error narrowing", functionalDetailTests, () => {
	const failure = Object.assign(new Error("boom"), {
		code: "ENOENT",
		status: 3,
		phase: "browser cleanup",
	});

	it("reads typed properties from caught errors", () => {
		expect(errorCode(failure)).toBe("ENOENT");
		expect(errorStatus(failure)).toBe(3);
		expect(errorPhase(failure)).toBe("browser cleanup");
		expect(errorMessage(failure)).toBe("boom");
	});

	it.each([
		["a string", "boom"],
		["null", null],
		["mistyped properties", { code: 1, status: "3", phase: 2 }],
	])("ignores %s", (_, caught) => {
		expect(errorCode(caught)).toBeUndefined();
		expect(errorStatus(caught)).toBeUndefined();
		expect(errorPhase(caught)).toBeUndefined();
	});

	it("stringifies non-Error values as the message", () => {
		expect(errorMessage("plain")).toBe("plain");
		expect(errorMessage(42)).toBe("42");
	});
});
