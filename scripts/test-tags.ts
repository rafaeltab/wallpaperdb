// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = "technique/example-based";

export const functionalDetailTests = {
	tags: ["scope/detail", "boundary/unit", "type/functional", examples],
};

// Repository tools run as real processes, such as Make, Node or shell scripts;
// their external commands may be controlled.
export const commandTests = {
	tags: ["scope/command", "boundary/integration", "type/functional", examples],
};

// Repository tools run in-process over real files or sockets.
export const packageInterfaceTests = {
	tags: [
		"scope/package-interface",
		"boundary/integration",
		"type/functional",
		examples,
	],
};

export const packageInterfaceIntegrationTests = {
	tags: [
		"scope/package-interface",
		"boundary/integration",
		"type/functional",
		examples,
	],
};
