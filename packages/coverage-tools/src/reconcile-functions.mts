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

function uniqueDeclarations(functions: FunctionMapping[]) {
	const byDeclaration = new Map<string, FunctionMapping | null>();
	for (const fn of functions) {
		const key = positionKey(fn.decl.start);
		byDeclaration.set(key, byDeclaration.has(key) ? null : fn);
	}
	return byDeclaration;
}

function couldBeShiftedCallback(fn: FunctionMapping) {
	return (
		/^\(anonymous_\d+\)$/.test(fn.name) &&
		fn.decl.start.line === fn.loc.start.line &&
		fn.loc.start.line < fn.loc.end.line &&
		Number.isFinite(fn.loc.end.column)
	);
}

function matchesBody(
	{ start, end }: Range,
	body: MethodDescriptor["bodySpan"],
) {
	// The opening brace can map to the preceding space. For the exclusive
	// end, the next mapped segment can fall after the closing brace and comma.
	return (
		start.line === body.startLine &&
		end.line === body.endLine &&
		start.column >= body.startColumn - 1 &&
		start.column <= body.startColumn &&
		end.column >= body.endColumn &&
		end.column <= body.endColumn + 2
	);
}

export async function reconcileFunctionRanges(
	previous: FunctionCoverage,
	incoming: FunctionCoverage,
) {
	if (previous.all || incoming.all) return;
	const previousFunctions = Object.values(previous.fnMap);
	const incomingFunctions = Object.values(incoming.fnMap);
	const incomingDeclarations = uniqueDeclarations(incomingFunctions);
	const candidates = [];
	for (const [declaration, left] of uniqueDeclarations(previousFunctions)) {
		const right = incomingDeclarations.get(declaration);
		if (
			left &&
			right &&
			couldBeShiftedCallback(left) &&
			couldBeShiftedCallback(right) &&
			rangeKey(left.loc) !== rangeKey(right.loc)
		) {
			candidates.push({ declaration, left, right });
		}
	}
	if (candidates.length === 0) return;

	const methods = await parseFileMethods(incoming.path).catch(
		(error: unknown) => {
			// Reports can still be merged when the original source is unavailable.
			if (
				error instanceof ParseError ||
				(isRecord(error) && error.code === "ENOENT")
			) {
				return [];
			}
			throw error;
		},
	);

	for (const { declaration, left, right } of candidates) {
		const callbacks = methods.filter(
			({ functionSpan }) =>
				functionSpan &&
				positionKey({
					line: functionSpan.startLine,
					column: functionSpan.startColumn,
				}) === declaration,
		);
		if (callbacks.length !== 1) continue;

		const { bodySpan: body } = callbacks[0];
		if (!matchesBody(left.loc, body) || !matchesBody(right.loc, body)) continue;

		const canonical = {
			start: { line: body.startLine, column: body.startColumn },
			end: { line: body.endLine, column: body.endColumn },
		};
		const key = rangeKey(canonical);
		if (
			previousFunctions.some((fn) => fn !== left && rangeKey(fn.loc) === key) ||
			incomingFunctions.some((fn) => fn !== right && rangeKey(fn.loc) === key)
		) {
			continue;
		}
		left.loc = canonical;
		right.loc = canonical;
	}
}
