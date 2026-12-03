import assert from "node:assert/strict";
import type {
	FileCoverageData,
	Location,
	Range,
} from "@wallpaperdb/istanbul-lib-coverage";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeLineEnd(span: unknown) {
	if (isRecord(span) && isRecord(span.end) && span.end.column === null) {
		// Vitest serializes Infinity as null. Restore it for coverage merging and rendering.
		span.end.column = Infinity;
	}
}

function isImplicitElse(span: unknown) {
	return (
		isRecord(span) &&
		isRecord(span.start) &&
		isRecord(span.end) &&
		Object.keys(span.start).length === 0 &&
		Object.keys(span.end).length === 0
	);
}

function recordValues(value: unknown): unknown[] {
	return isRecord(value) ? Object.values(value) : [];
}

function normalizeBranchEntry(entry: unknown) {
	if (!isRecord(entry)) return;
	normalizeLineEnd(entry.loc);
	if (!Array.isArray(entry.locations)) return;
	// Vitest leaves the false path of an if without an else empty. Keep its
	// counter at the enclosing decision and leave other missing ranges invalid.
	if (
		entry.type === "if" &&
		entry.locations.length === 2 &&
		isImplicitElse(entry.locations[1])
	) {
		entry.locations[1] = entry.loc;
	}
	for (const location of entry.locations) normalizeLineEnd(location);
}

export function normalizeVitestCoverage(file: unknown) {
	if (!isRecord(file)) return;
	for (const span of recordValues(file.statementMap)) normalizeLineEnd(span);
	for (const entry of recordValues(file.fnMap)) {
		if (!isRecord(entry)) continue;
		normalizeLineEnd(entry.decl);
		normalizeLineEnd(entry.loc);
	}
	for (const entry of recordValues(file.branchMap)) normalizeBranchEntry(entry);
}

function validatePoint(
	point: Record<string, unknown>,
	allowUnboundedColumn: boolean,
): asserts point is Record<string, unknown> & Location {
	assert(
		typeof point.line === "number" &&
			Number.isInteger(point.line) &&
			point.line >= 1,
		"Invalid coverage line",
	);
	assert(
		typeof point.column === "number" &&
			(Number.isInteger(point.column) ||
				(allowUnboundedColumn && point.column === Infinity)) &&
			point.column >= 0,
		"Invalid coverage column",
	);
}

function validateSpan(span: unknown): asserts span is Range {
	assert(
		isRecord(span) && isRecord(span.start) && isRecord(span.end),
		"Invalid coverage span",
	);
	const { start, end } = span;
	validatePoint(start, start === end);
	validatePoint(end, true);
	assert(
		end.line > start.line ||
			(end.line === start.line && end.column >= start.column),
		"Invalid coverage span",
	);
}

const coverageMaps = [
	["statementMap", "s"],
	["fnMap", "f"],
	["branchMap", "b"],
] as const;

function validateMappingEntry(
	map: (typeof coverageMaps)[number][0],
	entry: unknown,
	hitCount: number,
) {
	if (map === "statementMap") {
		validateSpan(entry);
		return;
	}
	assert(isRecord(entry), `Invalid ${map} entry`);
	validateSpan(entry.loc);
	if (map === "fnMap") {
		validateSpan(entry.decl);
		return;
	}
	assert(
		Array.isArray(entry.locations) && entry.locations.length === hitCount,
		"Invalid branch locations",
	);
	for (const location of entry.locations) validateSpan(location);
}

export function validateFileCoverage(
	file: unknown,
): asserts file is FileCoverageData & Record<string, unknown> {
	assert(
		isRecord(file) && typeof file.path === "string" && file.path.length > 0,
		"Invalid coverage file",
	);
	for (const [map, counts] of coverageMaps) {
		const mappings: unknown = file[map];
		const counters: unknown = file[counts];
		assert(
			isRecord(mappings) && isRecord(counters),
			`Missing ${map}/${counts}`,
		);
		assert.deepEqual(
			Object.keys(mappings).sort(),
			Object.keys(counters).sort(),
			`Mismatched ${map}/${counts}`,
		);
		for (const [id, entry] of Object.entries(mappings)) {
			const hits: unknown = counts === "b" ? counters[id] : [counters[id]];
			assert(
				Array.isArray(hits) &&
					hits.every(
						(hit: unknown) =>
							typeof hit === "number" && Number.isSafeInteger(hit) && hit >= 0,
					),
				"Invalid coverage counters",
			);
			validateMappingEntry(map, entry, hits.length);
		}
	}
}
