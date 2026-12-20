// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = "technique/example-based";

export const functionalDetailTests = {
	tags: ["scope/detail", "boundary/unit", "type/functional", examples],
};

// The tools' executables run as real processes over temporary or repository files.
export const commandTests = {
	tags: ["scope/command", "boundary/integration", "type/functional", examples],
};

// Exported functions run in-process over coverage recorded by real processes or real files.
export const packageInterfaceTests = {
	tags: [
		"scope/package-interface",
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
