interface Failure {
	test: string;
	error: string;
}

export type Outcome =
	| { kind: "passed"; tests: string[] }
	| { kind: "failed"; tests: string[]; failures: Failure[] }
	| { kind: "invalid"; reason: string };

interface Side {
	failed: number;
	runs: number;
}

/** Splits like a shell, but expands nothing: only `\"` is an escape, inside double quotes. */
export function splitArguments(text: string) {
	const word = /(?:[^\s"']|"(?:\\"|[^"])*"|'[^']*')+/g;
	if (/\S/.test(text.replace(word, "")))
		throw new Error(`Unclosed quote in ARGS: ${text}`);
	return (text.match(word) ?? []).map((quoted) =>
		quoted.replace(
			/"((?:\\"|[^"])*)"|'([^']*)'/g,
			(_, double?: string, single?: string) =>
				double?.replaceAll('\\"', '"') ?? single ?? "",
		),
	);
}

/** The `-t` filter, which Vitest matches against "suite > test". */
export function testNamePattern(words: string[]) {
	for (const [index, word] of words.entries()) {
		const option = /^(?:-t|--testNamePattern)(?:=(.*))?$/s.exec(word);
		const pattern = option && (option[1] ?? words[index + 1]);
		if (pattern) return new RegExp(pattern);
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function records(value: unknown) {
	if (!Array.isArray(value)) throw new Error("Expected a list");
	return value.filter(isRecord);
}

function firstLine(messages: unknown) {
	return Array.isArray(messages) ? String(messages[0]).split("\n")[0] : "";
}

const ancestors = (titles: unknown) => (Array.isArray(titles) ? titles : []);

function reportedTests(report: string) {
	try {
		const parsed: unknown = JSON.parse(report);
		return records(isRecord(parsed) && parsed.testResults)
			.flatMap((file) => records(file.assertionResults))
			.map((test) => ({
				name: [...ancestors(test.ancestorTitles), test.title].join(" > "),
				status: String(test.status),
				error: firstLine(test.failureMessages),
			}));
	} catch {
		return undefined;
	}
}

/** Counts a run only when every selected test ran; anything else is invalid, never a pass. */
export function classifyRun(
	report: string | undefined,
	exitCode: number,
	pattern?: RegExp,
): Outcome {
	const invalid = (reason: string): Outcome => ({ kind: "invalid", reason });
	if (report === undefined)
		return invalid(`the runner exited with ${exitCode} without a report`);
	const reported = reportedTests(report);
	if (!reported) return invalid("Vitest's JSON report is unreadable");
	const tests = reported.filter(({ name }) => !pattern || pattern.test(name));
	if (tests.length === 0)
		return invalid(
			'no selected test ran; -t is a regular expression over "suite > test"',
		);
	const idle = tests.filter(
		({ status }) => status !== "passed" && status !== "failed",
	);
	if (idle.length > 0)
		return invalid(`selected but ${idle[0].status}: ${idle[0].name}`);
	const failures = tests
		.filter(({ status }) => status === "failed")
		.map(({ name, error }) => ({ test: name, error }));
	const names = tests.map(({ name }) => name);
	if (failures.length > 0) return { kind: "failed", tests: names, failures };
	if (exitCode !== 0)
		return invalid(`every test passed, but the runner exited with ${exitCode}`);
	return { kind: "passed", tests: names };
}

/** Groups by test and error, ignoring numbers and UUIDs that change between runs. */
export function groupFailures(runs: { log: string; failures: Failure[] }[]) {
	const groups = new Map<string, Failure & { runs: number; log: string }>();
	for (const { log, failures } of runs) {
		for (const failure of failures) {
			const error = failure.error.replace(
				/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\d+/gi,
				"#",
			);
			const key = `${failure.test}\n${error}`;
			const group = groups.get(key);
			if (group) group.runs++;
			else groups.set(key, { ...failure, runs: 1, log });
		}
	}
	return [...groups.values()].sort((a, b) => b.runs - a.runs);
}

/** Lower end of the 95% Wilson score interval. */
export function wilsonLowerBound(hits: number, runs: number) {
	const z = 1.959964;
	const rate = hits / runs;
	const centre = rate + z ** 2 / (2 * runs);
	const margin =
		z * Math.sqrt((rate * (1 - rate)) / runs + z ** 2 / (4 * runs ** 2));
	return Math.max(0, (centre - margin) / (1 + z ** 2 / runs));
}

/** Clean runs after which a test that still fails at `rate` has under a 0.5% chance to look fixed. */
export function requiredCleanRuns(rate: number) {
	return Math.ceil(Math.log(0.005) / Math.log(1 - rate));
}

export function verdict(current: Side, base?: Side) {
	const needed = ({ failed, runs }: Side) =>
		requiredCleanRuns(wilsonLowerBound(failed, runs));
	if (current.failed > 0)
		return {
			result: "FAILED",
			reason: `a fix needs ${needed(base?.failed ? base : current)} clean runs`,
		};
	if (!base) return { result: "PASSED", reason: "no run failed" };
	if (base.failed === 0)
		return {
			result: "NOT PROVEN",
			reason: "the base never failed; raise RUNS or BURNERS",
		};
	const proven = current.runs >= needed(base);
	return {
		result: proven ? "PROVEN" : "NOT PROVEN",
		reason: `${current.runs} clean runs; the base's failure rate asks for ${needed(base)}`,
	};
}
