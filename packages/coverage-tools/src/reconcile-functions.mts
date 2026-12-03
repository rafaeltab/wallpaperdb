import {
	ParseError,
	parseFileMethods,
	type MethodDescriptor,
} from "@wallpaperdb/crap-typescript-core";
import type {
	FileCoverageData,
	FunctionMapping,
	Location,
	Range,
} from "@wallpaperdb/istanbul-lib-coverage";
import { isRecord } from "./coverage-validation.js";

type FunctionCoverage = Pick<FileCoverageData, "all" | "fnMap" | "path">;

const positionKey = ({ line, column }: Location) => `${line}:${column}`;
const rangeKey = ({ start, end }: Range) =>
	`${positionKey(start)}-${positionKey(end)}`;

function isMultilineBody({ decl, loc }: FunctionMapping) {
	return decl.start.line === loc.start.line && loc.start.line < loc.end.line;
}

function isRemappedCallback(fn: FunctionMapping) {
	return (
		/^\(anonymous_\d+\)$/.test(fn.name) &&
		Number.isFinite(fn.loc.end.column) &&
		isMultilineBody(fn)
	);
}

function callbackDeclarations(functions: FunctionMapping[]) {
	const byDeclaration = new Map<string, FunctionMapping | null>();
	for (const fn of functions) {
		const key = positionKey(fn.decl.start);
		byDeclaration.set(key, byDeclaration.has(key) ? null : fn);
	}
	return [...byDeclaration].flatMap(([key, fn]) =>
		fn && isRemappedCallback(fn) ? [[key, fn] as const] : [],
	);
}

function shiftedPairs(
	previous: FunctionMapping[],
	incoming: FunctionMapping[],
) {
	const incomingDeclarations = new Map(callbackDeclarations(incoming));
	const pairs = [];
	for (const [declaration, left] of callbackDeclarations(previous)) {
		const right = incomingDeclarations.get(declaration);
		if (right && rangeKey(left.loc) !== rangeKey(right.loc)) {
			pairs.push({ declaration, left, right });
		}
	}
	return pairs;
}

function isWithinBoundary(
	point: Location,
	line: number,
	min: number,
	max: number,
) {
	return point.line === line && point.column >= min && point.column <= max;
}

function matchesBody(
	{ start, end }: Range,
	body: MethodDescriptor["bodySpan"],
) {
	// The opening brace can map to the preceding space. For the exclusive
	// end, the next mapped segment can fall after the closing brace and comma.
	return (
		isWithinBoundary(
			start,
			body.startLine,
			body.startColumn - 1,
			body.startColumn,
		) && isWithinBoundary(end, body.endLine, body.endColumn, body.endColumn + 2)
	);
}

function sourceBody(methods: MethodDescriptor[], declaration: string) {
	const matches = methods.filter(
		({ functionSpan }) =>
			functionSpan &&
			positionKey({
				line: functionSpan.startLine,
				column: functionSpan.startColumn,
			}) === declaration,
	);
	return matches.length === 1 ? matches[0].bodySpan : undefined;
}

function rangeOccupied(
	functions: FunctionMapping[],
	candidate: FunctionMapping,
	key: string,
) {
	return functions.some((fn) => fn !== candidate && rangeKey(fn.loc) === key);
}

function canonicalRange(
	body: MethodDescriptor["bodySpan"],
	pair: { left: FunctionMapping; right: FunctionMapping },
	previous: FunctionMapping[],
	incoming: FunctionMapping[],
) {
	if (!matchesBody(pair.left.loc, body) || !matchesBody(pair.right.loc, body))
		return;
	const canonical = {
		start: { line: body.startLine, column: body.startColumn },
		end: { line: body.endLine, column: body.endColumn },
	};
	const key = rangeKey(canonical);
	if (
		rangeOccupied(previous, pair.left, key) ||
		rangeOccupied(incoming, pair.right, key)
	)
		return;
	return canonical;
}

function useAlignedRanges(
	pair: { left: FunctionMapping; right: FunctionMapping; declaration: string },
	methods: MethodDescriptor[],
	previous: FunctionMapping[],
	incoming: FunctionMapping[],
) {
	const body = sourceBody(methods, pair.declaration);
	if (!body) return;
	const canonical = canonicalRange(body, pair, previous, incoming);
	if (!canonical) return;
	pair.left.loc = canonical;
	pair.right.loc = canonical;
}

function missingSource(error: unknown) {
	return isRecord(error) && error.code === "ENOENT";
}

function sourceMethods(path: string) {
	return parseFileMethods(path).catch((error: unknown) => {
		// Reports can still be merged when the original source is unavailable.
		if (error instanceof ParseError || missingSource(error)) return [];
		throw error;
	});
}

export async function reconcileFunctionRanges(
	previous: FunctionCoverage,
	incoming: FunctionCoverage,
) {
	if (previous.all || incoming.all) return;
	const previousFunctions = Object.values(previous.fnMap);
	const incomingFunctions = Object.values(incoming.fnMap);
	const pairs = shiftedPairs(previousFunctions, incomingFunctions);
	if (pairs.length === 0) return;
	const methods = await sourceMethods(incoming.path);
	for (const pair of pairs) {
		useAlignedRanges(pair, methods, previousFunctions, incomingFunctions);
	}
}
