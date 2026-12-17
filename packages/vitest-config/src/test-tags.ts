import type { TestTagDefinition } from "vitest";
import type { Reporter, TestModule } from "vitest/node";

type Boundary = "unit" | "integration" | "e2e";
type TestType = "functional" | "contract";

interface ScopeRule {
	description: string;
	boundaries: readonly Boundary[];
	types: readonly TestType[];
}

// Mirrors TESTING_GLOSSARY.md; each scope permits only its glossary boundaries and type.
const scopes: Record<string, ScopeRule> = {
	capability: {
		description: "Capability through its driving port with controlled adapters",
		boundaries: ["unit"],
		types: ["functional"],
	},
	"driving-adapter": {
		description: "Driving adapter contract",
		boundaries: ["unit", "integration"],
		types: ["contract"],
	},
	"driven-adapter": {
		description: "Driven adapter contract",
		boundaries: ["unit", "integration"],
		types: ["contract"],
	},
	component: {
		description: "UI component behavior",
		boundaries: ["unit"],
		types: ["functional"],
	},
	"service-composition": {
		description: "Service wiring with real production adapters",
		boundaries: ["integration"],
		types: ["functional"],
	},
	"ui-composition": {
		description: "Assembled frontend wiring with mocked backend services",
		boundaries: ["integration"],
		types: ["functional"],
	},
	journey: {
		description: "Complete user journey through the web UI",
		boundaries: ["e2e"],
		types: ["functional"],
	},
	detail: {
		description: "Focused test of a small subject's public interface",
		boundaries: ["unit"],
		types: ["functional", "contract"],
	},
	"package-interface": {
		description:
			"Shared package or repository tool through its exported interface",
		boundaries: ["unit", "integration"],
		types: ["functional"],
	},
	command: {
		description: "Package or tool executable run as a real process",
		boundaries: ["integration"],
		types: ["functional"],
	},
};

const descriptions: Record<string, string> = {
	...Object.fromEntries(
		Object.entries(scopes).map(([name, rule]) => [
			`scope/${name}`,
			rule.description,
		]),
	),
	"type/functional": "Verifies required behavior",
	"type/contract": "Verifies adherence to a specified contract",
	"boundary/unit": "Dependencies outside the subject are controlled",
	"boundary/integration":
		"Production implementations across interfaces or with real infrastructure",
	"boundary/e2e": "Complete workflow through the assembled system",
	"purpose/acceptance": "Verifies an agreed acceptance criterion",
	"purpose/regression": "Detects unwanted changes to established behavior",
	"technique/example-based": "Explicitly selected inputs and outcomes",
	"technique/property-based": "A stated property across generated inputs",
	"technique/fuzz": "Generated or mutated inputs to find failures",
	"status/flaky": "Observed inconsistent outcomes",
	"status/quarantined": "Temporarily excluded pending repair",
};

const POSITIVE_QUARANTINED_FILTER =
	/(?<!(?:!|\bnot)[ \t(]*)(?<![\w/-])status\/quarantined(?![\w/-])/;

/** Returns whether CLI `--tags-filter` arguments explicitly opt in to quarantined tests. */
export function selectsQuarantinedTests(
	argv: readonly string[] = process.argv,
): boolean {
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const filter = arg.startsWith("--tags-filter=")
			? arg.slice("--tags-filter=".length)
			: arg === "--tags-filter"
				? argv[index + 1]
				: undefined;
		if (filter && POSITIVE_QUARANTINED_FILTER.test(filter)) return true;
	}
	return false;
}

/** Builds TESTING_GLOSSARY.md tag definitions, skipping quarantined tests unless explicitly selected. */
export function createTestingGlossaryTags(
	argv: readonly string[] = process.argv,
): TestTagDefinition[] {
	const skipQuarantined = !selectsQuarantinedTests(argv);
	return Object.entries(descriptions).map(([name, description]) =>
		name === "status/quarantined"
			? { name, description, skip: skipQuarantined }
			: { name, description },
	);
}

/** Tag definitions from TESTING_GLOSSARY.md for Vitest's `test.tags` option. */
export const testingGlossaryTags: TestTagDefinition[] =
	createTestingGlossaryTags();

function valuesOf(tags: readonly string[], dimension: string) {
	const prefix = `${dimension}/`;
	return [
		...new Set(
			tags
				.filter((tag) => tag.startsWith(prefix))
				.map((tag) => tag.slice(prefix.length)),
		),
	];
}

/** Returns why effective tags violate the glossary, or nothing when they are valid. */
export function testTagViolations(tags: readonly string[]): string[] {
	const [scope, ...extraScopes] = valuesOf(tags, "scope");
	const [boundary, ...extraBoundaries] = valuesOf(tags, "boundary");
	const violations: string[] = [];
	if (!scope) violations.push("missing a scope/* tag");
	if (extraScopes.length) violations.push("has more than one scope/* tag");
	if (!boundary) violations.push("missing a boundary/* tag");
	if (extraBoundaries.length)
		violations.push("has more than one boundary/* tag");
	const rule =
		scope && Object.hasOwn(scopes, scope) ? scopes[scope] : undefined;
	if (scope && !rule) violations.push(`scope/${scope} is not a glossary scope`);
	if (!rule || extraScopes.length) return violations;
	if (boundary && !extraBoundaries.length) {
		if (!rule.boundaries.some((allowed) => allowed === boundary))
			violations.push(`scope/${scope} does not permit boundary/${boundary}`);
	}
	for (const type of valuesOf(tags, "type")) {
		if (!rule.types.some((allowed) => allowed === type))
			violations.push(`scope/${scope} does not permit type/${type}`);
	}
	return violations;
}

/**
 * Fails the run when a collected test, including one excluded by a tag filter,
 * lacks a valid glossary classification. Filtering by tags would otherwise
 * silently omit an unclassified test from every selection.
 */
export class TestTagPolicy implements Reporter {
	private violations: string[] = [];

	onTestRunStart() {
		this.violations = [];
	}

	onTestModuleCollected(module: TestModule) {
		for (const test of module.children.allTests()) {
			const problems = testTagViolations(test.tags);
			if (problems.length)
				this.violations.push(
					`${module.relativeModuleId} > ${test.fullName}: ${problems.join("; ")}`,
				);
		}
	}

	onTestRunEnd() {
		if (!this.violations.length) return;
		process.exitCode = 1;
		console.error(
			[
				"Tests without a valid TESTING_GLOSSARY.md classification:",
				...this.violations.map((violation) => `  ${violation}`),
			].join("\n"),
		);
	}
}
