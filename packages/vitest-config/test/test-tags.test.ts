import { describe, expect, it } from "vitest";
import { testingGlossaryTags, testTagViolations } from "../src/test-tags.ts";

const detail = {
	tags: [
		"scope/detail",
		"boundary/unit",
		"type/functional",
		"technique/example-based",
	],
};

describe("glossary test tag policy", detail, () => {
	it("defines every tag dimension named by the glossary", () => {
		const names = testingGlossaryTags.map((tag) => tag.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"scope/capability",
				"scope/journey",
				"type/contract",
				"boundary/e2e",
				"purpose/regression",
				"technique/property-based",
				"status/quarantined",
			]),
		);
		expect(new Set(names).size).toBe(names.length);
	});

	it.each([
		[["scope/capability", "boundary/unit"]],
		[["scope/driven-adapter", "boundary/integration", "type/contract"]],
		[["scope/detail", "boundary/unit", "type/contract", "type/functional"]],
		[["scope/journey", "boundary/e2e", "status/flaky", "purpose/regression"]],
	])("accepts a permitted classification %j", (tags) => {
		expect(testTagViolations(tags)).toEqual([]);
	});

	it.each([
		[["boundary/unit"], ["missing a scope/* tag"]],
		[["scope/capability"], ["missing a boundary/* tag"]],
		[
			["scope/capability", "scope/detail", "boundary/unit"],
			["has more than one scope/* tag"],
		],
		[
			["scope/detail", "boundary/unit", "boundary/integration"],
			["has more than one boundary/* tag"],
		],
		[
			["scope/capability", "boundary/integration"],
			["scope/capability does not permit boundary/integration"],
		],
		[
			["scope/service-composition", "boundary/unit"],
			["scope/service-composition does not permit boundary/unit"],
		],
		[
			["scope/driving-adapter", "boundary/unit", "type/functional"],
			["scope/driving-adapter does not permit type/functional"],
		],
	])("rejects %j", (tags, violations) => {
		expect(testTagViolations(tags)).toEqual(violations);
	});

	it("counts a tag inherited and redeclared as one classification", () => {
		expect(
			testTagViolations(["scope/detail", "boundary/unit", "scope/detail"]),
		).toEqual([]);
	});
});
