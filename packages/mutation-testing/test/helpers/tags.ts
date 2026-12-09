// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
// Stryker's instrumenter runs in-process as a library; snippets are inline input.
export const functionalDetailTests = {
	tags: [
		"scope/detail",
		"boundary/unit",
		"type/functional",
		"technique/example-based",
	],
};
