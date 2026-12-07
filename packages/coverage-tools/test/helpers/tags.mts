// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = "technique/example-based";

export const functionalDetailTests = {
	tags: ["scope/detail", "boundary/unit", "type/functional", examples],
};

// The tools run as real processes over temporary or repository files.
export const serviceCompositionTests = {
	tags: [
		"scope/service-composition",
		"boundary/integration",
		"type/functional",
		examples,
	],
};

// The converter's contract is checked against coverage recorded by a real Node process.
export const drivenAdapterIntegrationTests = {
	tags: [
		"scope/driven-adapter",
		"boundary/integration",
		"type/contract",
		examples,
	],
};
