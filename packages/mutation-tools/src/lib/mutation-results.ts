import type { MutationReport, Mutant, TestFile } from "./mutation-types.ts";
import { createHash } from "node:crypto";

export const hash = (value: string | NodeJS.ArrayBufferView<ArrayBufferLike>) =>
	createHash("sha256").update(value).digest("hex");

// Native ids are local to a Stryker invocation. Never join stages by those ids.
export function mutationId(name: string, source: string, mutant: Mutant) {
	return hash(
		JSON.stringify([
			name,
			hash(source),
			mutant.mutatorName,
			mutant.replacement,
			[mutant.location.start.line, mutant.location.start.column],
			[mutant.location.end.line, mutant.location.end.column],
		]),
	);
}

export const isProcessed = (mutant: Pick<Mutant, "status"> | undefined) =>
	["Killed", "Survived", "NoCoverage", "Timeout", "CompileError"].includes(
		mutant?.status ?? "",
	);

type TestVersions = Map<string, Map<string, TestFile>>;

function indexSnapshotTests(
	report: MutationReport,
	testVersions: TestVersions,
) {
	const ids = new Map<string, string>();
	for (const [name, file] of Object.entries(report.testFiles)) {
		const versions = testVersions.get(name) ?? new Map<string, TestFile>();
		testVersions.set(name, versions);
		const metadata = versions.get(file.source) ?? { ...file, tests: [] };
		versions.set(file.source, metadata);
		for (const test of file.tests) {
			const id = hash(
				JSON.stringify([name, file.source, test.name, test.location]),
			);
			ids.set(test.id, id);
			if (!metadata.tests.some((existing) => existing.id === id))
				metadata.tests.push({ ...test, id });
		}
	}
	return ids;
}

function mergeMutant(
	entries: Map<string, Mutant>,
	id: string,
	mutant: Mutant,
	ids: Map<string, string>,
) {
	const previous = entries.get(id);
	const outcomes = [
		...new Set(
			[previous, mutant].flatMap(
				(result) =>
					result?.conflictingStatuses ??
					(result && isProcessed(result) ? [result.status] : []),
			),
		),
	].sort();
	const coveredBy = mutant.coveredBy?.map((t) => ids.get(t) ?? t);
	if (outcomes.length > 1) {
		// A conflict survives later partial snapshots and prevents native reuse.
		entries.set(id, {
			...mutant,
			id,
			status: "RuntimeError",
			statusReason: `Conflicting checkpoint outcomes: ${outcomes.join(", ")}`,
			conflictingStatuses: outcomes,
			coveredBy,
			killedBy: [],
		});
	} else if (!previous || isProcessed(mutant) || !isProcessed(previous)) {
		// A partial writer cannot erase another writer's completed progress.
		entries.set(id, {
			...mutant,
			id,
			coveredBy,
			killedBy: mutant.killedBy?.map((t) => ids.get(t) ?? t),
		});
	}
}

function mergeSnapshotMutants(
	result: MutationReport,
	mutants: Map<string, Map<string, Mutant>>,
	report: MutationReport,
	ids: Map<string, string>,
) {
	for (const [name, file] of Object.entries(report.files)) {
		let entries = mutants.get(name);
		if (!entries || result.files[name]?.source !== file.source) {
			result.files[name] = { ...file, mutants: [] };
			entries = new Map();
			mutants.set(name, entries);
		}
		for (const mutant of file.mutants)
			mergeMutant(entries, mutationId(name, file.source, mutant), mutant, ids);
	}
}

function testReferences(mutant: Mutant) {
	return [...(mutant.coveredBy ?? []), ...(mutant.killedBy ?? [])];
}

function retainTestMetadata(versions: TestVersions, mutants: Mutant[]) {
	const terminalTests = new Set(
		mutants.filter(isProcessed).flatMap(testReferences),
	);
	const testFiles: MutationReport["testFiles"] = {};
	for (const [name, versionsBySource] of versions) {
		const candidates = [...versionsBySource.values()];
		const evidence = candidates.filter((file) =>
			file.tests.some((test) => terminalTests.has(test.id)),
		);
		// A plan-only snapshot cannot replace metadata backing retained results.
		const metadata = evidence.at(-1) ?? candidates.at(-1);
		if (metadata) testFiles[name] = metadata;
	}
	return testFiles;
}

function invalidateMissingTestReferences(
	mutants: Mutant[],
	testFiles: MutationReport["testFiles"],
) {
	const availableTests = new Set(
		Object.values(testFiles).flatMap((file) =>
			file.tests.map((test) => test.id),
		),
	);
	for (const mutant of mutants) {
		if (testReferences(mutant).every((id) => availableTests.has(id))) continue;
		if (isProcessed(mutant)) {
			mutant.status = "RuntimeError";
			mutant.statusReason =
				"Checkpoint test metadata is incompatible with retained evidence";
		}
		mutant.coveredBy = [];
		mutant.killedBy = [];
	}
}

/** Merge independent snapshots without confusing local test ids or sources. */
export function mergeReports(reports: MutationReport[]) {
	const result: MutationReport = {
		schemaVersion: "1.0",
		files: {},
		testFiles: {},
	};
	const mutants = new Map<string, Map<string, Mutant>>();
	const testVersions: TestVersions = new Map();
	for (const report of reports) {
		const ids = indexSnapshotTests(report, testVersions);
		mergeSnapshotMutants(result, mutants, report, ids);
	}
	for (const [name, entries] of mutants)
		result.files[name].mutants = [...entries.values()];
	const retained = Object.values(result.files).flatMap((file) => file.mutants);
	result.testFiles = retainTestMetadata(testVersions, retained);
	invalidateMissingTestReferences(retained, result.testFiles);
	return result;
}

export function resultIndex(report: MutationReport | undefined) {
	return new Map(
		Object.entries(report?.files ?? {}).flatMap(([name, file]) =>
			file.mutants.map((mutant) => [
				mutationId(name, file.source, mutant),
				{ ...mutant, file: name },
			]),
		),
	);
}

function combinedStatus(
	unit: Mutant | undefined,
	integration: Mutant | undefined,
	hasUnit: boolean,
	applicable: () => boolean,
) {
	const unitStatus = unit?.status ?? "Pending";
	if (hasUnit && !["Survived", "NoCoverage"].includes(unitStatus))
		return unitStatus;
	if (!applicable()) return hasUnit ? unitStatus : "Pending";
	const integrationStatus = integration?.status ?? "Pending";
	if (integrationStatus === "Ignored") return "Pending";
	if (integrationStatus === "NoCoverage" && unit?.status === "Survived")
		return "Survived";
	return integrationStatus;
}

function integrationStageStatus(
	unit: Mutant | undefined,
	integration: Mutant | undefined,
	applicable: () => boolean,
) {
	if (unit?.status === "Killed") return "skipped-unit-kill";
	return applicable() ? (integration?.status ?? "Pending") : "not-applicable";
}

export function combineStages(
	unit: MutationReport | undefined,
	integration: MutationReport | undefined,
	applicable: (file: string) => boolean,
	hasUnit: boolean = Boolean(unit),
) {
	const units = resultIndex(unit),
		integrations = resultIndex(integration);
	const entries = new Map([...integrations, ...units]);
	return [...entries].map(([id, mutant]) => {
		const u = units.get(id),
			i = integrations.get(id);
		const appliesToFile = () => applicable(mutant.file);
		return {
			id,
			file: mutant.file,
			location: mutant.location,
			mutatorName: mutant.mutatorName,
			replacement: mutant.replacement,
			status: combinedStatus(u, i, hasUnit, appliesToFile),
			stages: {
				unit: u?.status ?? (unit ? "Pending" : "not-applicable"),
				integration: integrationStageStatus(u, i, appliesToFile),
			},
		};
	});
}

export function resultCounts(mutants: Pick<Mutant, "status">[]) {
	const counts: Record<string, number> = {};
	for (const mutant of mutants)
		counts[mutant.status] = (counts[mutant.status] ?? 0) + 1;
	const processed = mutants.filter(isProcessed).length;
	const scoreDenominator =
		(counts.Killed ?? 0) +
		(counts.Survived ?? 0) +
		(counts.NoCoverage ?? 0) +
		(counts.Timeout ?? 0) +
		(counts.CompileError ?? 0) +
		(counts.RuntimeError ?? 0);
	return {
		counts,
		total: mutants.length,
		processed,
		pending: mutants.length - processed,
		errors: (counts.RuntimeError ?? 0) + (counts.CompileError ?? 0),
		// Timeouts and invalid execution never increase the kill rate.
		mutationScore: scoreDenominator
			? (100 * (counts.Killed ?? 0)) / scoreDenominator
			: null,
	};
}
