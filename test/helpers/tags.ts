// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = "technique/example-based";

// Repository tooling runs Vitest, Node or workspace configuration over real files and processes.
export const serviceCompositionTests = {
	tags: [
		"scope/service-composition",
		"boundary/integration",
		"type/functional",
		examples,
	],
};
