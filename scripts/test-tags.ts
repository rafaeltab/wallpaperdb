// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = "technique/example-based";

export const functionalDetailTests = {
	tags: ["scope/detail", "boundary/unit", "type/functional", examples],
};

// Repository tools run as real processes, such as Make, Git, Node or shell
// scripts, or serve real sockets; their external commands may be controlled.
export const serviceCompositionTests = {
	tags: [
		"scope/service-composition",
		"boundary/integration",
		"type/functional",
		examples,
	],
};
