import { LimitFileSizeError } from "./error.ts";

/**
 * Compiles an ordered pattern list into a path matcher. The last pattern that
 * matches a path decides: a `!` pattern excludes it and any other includes it.
 * A path no pattern matches is excluded.
 */
export function compilePatterns(
	patterns: readonly string[],
): (path: string) => boolean {
	const compiled = patterns.map(compilePattern).reverse();
	return (path) => {
		for (const { include, expression } of compiled) {
			if (expression.test(path)) return include;
		}
		return false;
	};
}

function compilePattern(pattern: string) {
	const include = !pattern.startsWith("!");
	const body = include ? pattern : pattern.slice(1);
	try {
		if (/[@+!?*]\(/.test(pattern)) {
			throw new SyntaxError("extglobs are not supported");
		}
		const alternatives = expandBraces(body).map(compileAlternative);
		return {
			include,
			expression: new RegExp(`^(?:${alternatives.join("|")})$`),
		};
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		throw new LimitFileSizeError(
			`Unsupported file pattern ${JSON.stringify(pattern)}: ${error.message}`,
		);
	}
}

/** Expands `{a,b}` alternatives, which may nest and may span `/`. */
function expandBraces(pattern: string): string[] {
	const open = findOpeningBrace(pattern);
	if (open === -1) {
		if (pattern.includes("}")) throw new SyntaxError("unmatched `}`");
		return [pattern];
	}
	const { close, parts } = splitBrace(pattern, open);
	const prefix = pattern.slice(0, open);
	const suffixes = expandBraces(pattern.slice(close + 1));
	return parts.flatMap((part) =>
		expandBraces(part).flatMap((middle) =>
			suffixes.map((suffix) => prefix + middle + suffix),
		),
	);
}

function findOpeningBrace(pattern: string) {
	for (let index = 0; index < pattern.length; index++) {
		if (pattern[index] === "[") index = classEnd(pattern, index);
		else if (pattern[index] === "{") return index;
	}
	return -1;
}

function splitBrace(pattern: string, open: number) {
	const parts: string[] = [];
	let depth = 0;
	let start = open + 1;
	for (let index = open + 1; index < pattern.length; index++) {
		const character = pattern[index];
		if (character === "[") index = classEnd(pattern, index);
		else if (character === "{") depth++;
		else if (character === "," && depth === 0) {
			parts.push(pattern.slice(start, index));
			start = index + 1;
		} else if (character === "}" && depth-- === 0) {
			if (parts.length === 0) {
				throw new SyntaxError("braces need at least one `,`");
			}
			parts.push(pattern.slice(start, index));
			return { close: index, parts };
		}
	}
	throw new SyntaxError("unmatched `{`");
}

/** The index of the `]` that closes the class opened at `open`. */
function classEnd(pattern: string, open: number) {
	let index = open + 1;
	if (pattern[index] === "!" || pattern[index] === "^") index++;
	if (pattern[index] === "]") index++;
	const close = pattern.indexOf("]", index);
	if (close === -1) throw new SyntaxError("unmatched `[`");
	return close;
}

function compileAlternative(pattern: string) {
	if (pattern === "") throw new SyntaxError("empty pattern");
	if (pattern.includes("\\")) throw new SyntaxError("`\\` is not supported");
	const segments = splitSegments(pattern);
	return segments
		.map((_, index) => compilePathSegment(segments, index))
		.join("");
}

function splitSegments(pattern: string) {
	// Consecutive `**` segments match the same paths as one.
	const segments = pattern
		.split("/")
		.filter(
			(segment, index, all) => segment !== "**" || all[index - 1] !== "**",
		);
	if (segments.some((segment) => ["", ".", ".."].includes(segment))) {
		throw new SyntaxError(
			"paths are relative, with no empty, `.` or `..` segments",
		);
	}
	return segments;
}

function compilePathSegment(segments: string[], index: number) {
	const first = index === 0;
	const last = index === segments.length - 1;
	if (segments[index] === "**") return globstar(first, last);
	const separator = first || segments[index - 1] === "**" ? "" : "/";
	return separator + compileSegment(segments[index]);
}

/** `**` matches zero or more whole segments, but never an empty path. */
function globstar(first: boolean, last: boolean) {
	if (!last) return first ? "(?:[^/]+/)*" : "/(?:[^/]+/)*";
	return first ? "[^/]+(?:/[^/]+)*" : "(?:/[^/]+)*";
}

function compileSegment(segment: string) {
	if (segment.includes("**")) {
		throw new SyntaxError("`**` must be a whole path segment");
	}
	let expression = "";
	for (let index = 0; index < segment.length; index++) {
		const character = segment[index];
		if (character === "*") expression += "[^/]*";
		else if (character === "?") expression += "[^/]";
		else if (character === "[") {
			const close = classEnd(segment, index);
			expression += compileClass(segment.slice(index + 1, close));
			index = close;
		} else expression += escapeLiteral(character);
	}
	return expression;
}

function compileClass(body: string) {
	if (body.includes("[:")) {
		throw new SyntaxError("POSIX character classes are not supported");
	}
	const negated = body.startsWith("!") || body.startsWith("^");
	const members = (negated ? body.slice(1) : body).replace(/[\\\]^]/g, "\\$&");
	return negated ? `[^/${members}]` : `[${members}]`;
}

function escapeLiteral(character: string) {
	return character.replace(/[.+^${}()|[\]\\*?]/g, "\\$&");
}
