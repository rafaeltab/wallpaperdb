// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
// Each test builds its own temporary Git repository.
export const packageInterfaceTests = {
	tags: [
		"scope/package-interface",
		"boundary/integration",
		"type/functional",
		"technique/example-based",
	],
};

export const commandTests = {
	tags: [
		"scope/command",
		"boundary/integration",
		"type/functional",
		"technique/example-based",
	],
};
