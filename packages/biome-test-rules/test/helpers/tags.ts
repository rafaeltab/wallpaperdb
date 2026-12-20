// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = "technique/example-based";

// Biome hosts the rules as their runtime; temporary sources are fixture input.
// classification/uncertain: detail/unit — Biome runs as a real process that merely hosts the lint rules under test; does that process boundary make these integration?
export const functionalDetailTests = {
	tags: ["scope/detail", "boundary/unit", "type/functional", examples],
};

// Make, Turbo, Git and Biome run as real processes over an isolated repository.
export const commandTests = {
	tags: ["scope/command", "boundary/integration", "type/functional", examples],
};

// The repository's tracked files and Biome configuration are read in-process.
export const packageInterfaceTests = {
	tags: [
		"scope/package-interface",
		"boundary/integration",
		"type/functional",
		examples,
	],
};
