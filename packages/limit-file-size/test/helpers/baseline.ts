import fs from "node:fs";
import path from "node:path";

export const defaultBaselineFile = ".limit-file-size/baseline.json";

/** The version the package writes into a baseline it saves. */
export const packageVersion: string = JSON.parse(
	fs.readFileSync(path.join(import.meta.dirname, "../../package.json"), "utf8"),
).version;

/**
 * File content with exactly the given characters and lines: one `x` per
 * character not taken by a newline, then one newline per line.
 */
export function sized(characters: number, lines: number) {
	return `${"x".repeat(characters - lines)}${"\n".repeat(lines)}`;
}

/** A pretty baseline file, written out by hand as the format specifies. */
export function prettyBaseline(
	version: string,
	metrics: string[],
	entries: [string, (number | null)[]][],
) {
	const header = [
		"{",
		`  "version": "${version}",`,
		`  "metrics": [${metrics.map((metric) => `"${metric}"`).join(", ")}],`,
		`  "count": ${entries.length},`,
	];
	if (entries.length === 0) {
		return `${[...header, '  "baseline": {}', "}"].join("\n")}\n`;
	}
	const lines = entries.map(
		([file, values], index) =>
			`    "${file}": [${values.map(String).join(", ")}]${index === entries.length - 1 ? "" : ","}`,
	);
	return `${[...header, '  "baseline": {', ...lines, "  }", "}"].join("\n")}\n`;
}
