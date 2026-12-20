// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = "technique/example-based";

// Repository tooling, such as Make, Turbo, pnpm or Node, runs as real processes over real files.
export const commandTests = {
	tags: ["scope/command", "boundary/integration", "type/functional", examples],
};

// Repository configuration runs in-process through Vitest's Node API.
export const packageInterfaceTests = {
	tags: [
		"scope/package-interface",
		"boundary/integration",
		"type/functional",
		examples,
	],
};
