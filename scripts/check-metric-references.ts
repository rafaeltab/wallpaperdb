import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const SOURCE_METRIC_PATTERN =
	/\b(?:(?:record|create)(?:Counter|Histogram|UpDownCounter|Gauge|ObservableCounter|ObservableUpDownCounter|ObservableGauge)|Metric\.(?:counter|histogram|gauge|frequency|summary|timer))\(\s*(['"`])([a-zA-Z0-9_.-]+)\1/g;

const PROMETHEUS_SUFFIXES = ["_total", "_bucket", "_sum", "_count", "_ratio"];

const PROMQL_KEYWORDS = new Set([
	"and",
	"atan2",
	"avg",
	"bool",
	"bottomk",
	"by",
	"count",
	"count_values",
	"group",
	"group_left",
	"group_right",
	"ignoring",
	"inf",
	"max",
	"min",
	"nan",
	"offset",
	"on",
	"or",
	"quantile",
	"stddev",
	"stdvar",
	"sum",
	"topk",
	"unless",
	"without",
]);

const BUILTIN_EXACT_NAMES = new Set(["up", "target_info"]);

const BUILTIN_PREFIXES = [
	"caddy_",
	"container_",
	"db_client_",
	"go_",
	"http_client_",
	"http_server_",
	"node_",
	"nodejs_",
	"otel_",
	"pg_stat_",
	"process_",
	"prometheus_",
	"promhttp_",
	"rpc_",
	"scrape_",
	"v8js_",
];

const IGNORED_SOURCE_DIRECTORIES = new Set([
	"build",
	"coverage",
	"dist",
	"node_modules",
]);

function toPosixPath(filePath: string): string {
	return sep === "/" ? filePath : filePath.split(sep).join("/");
}

function normalizeMetricName(name: string): string {
	return name.replaceAll(/[.-]/g, "_");
}

function isBuiltinMetric(name: string): boolean {
	if (BUILTIN_EXACT_NAMES.has(name)) return true;
	return BUILTIN_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function stripComments(source: string): string {
	return source.replaceAll(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
}

function walkFiles(
	directory: string,
	predicate: (name: string) => boolean,
): string[] {
	if (!existsSync(directory)) return [];
	const files: string[] = [];
	const visit = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			const fullPath = join(current, entry.name);
			if (entry.isDirectory()) {
				if (IGNORED_SOURCE_DIRECTORIES.has(entry.name)) continue;
				visit(fullPath);
			} else if (entry.isFile() && predicate(entry.name)) {
				files.push(fullPath);
			}
		}
	};
	visit(directory);
	files.sort();
	return files;
}

function collectDefinedMetrics(root: string): Set<string> {
	const defined = new Set<string>();
	for (const parent of ["apps", "packages"]) {
		const parentDir = join(root, parent);
		if (!existsSync(parentDir)) continue;
		for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const srcDir = join(parentDir, entry.name, "src");
			const sourceFiles = walkFiles(
				srcDir,
				(name) =>
					/\.(?:ts|mts|tsx)$/.test(name) &&
					!/\.test\.(?:ts|mts|tsx)$/.test(name),
			);
			for (const file of sourceFiles) {
				const content = stripComments(readFileSync(file, "utf8"));
				for (const match of content.matchAll(SOURCE_METRIC_PATTERN)) {
					if (match[2]) defined.add(normalizeMetricName(match[2]));
				}
			}
		}
	}
	return defined;
}

function expandSimpleAlternation(pattern: string): string[] | undefined {
	const groupMatch = /\(([^()]+)\)/.exec(pattern);
	if (!groupMatch) {
		return /^[a-zA-Z0-9_:]+$/.test(pattern) ? [pattern] : undefined;
	}
	const prefix = pattern.slice(0, groupMatch.index);
	const suffix = pattern.slice(groupMatch.index + groupMatch[0].length);
	const alternatives = groupMatch[1].split("|");
	const results: string[] = [];
	for (const alt of alternatives) {
		const expanded = expandSimpleAlternation(`${prefix}${alt}${suffix}`);
		if (!expanded) return undefined;
		results.push(...expanded);
	}
	return results;
}

interface ExtractedMetricRef {
	readonly kind: "exact" | "regex";
	readonly value: string;
}

function splitSelectorBlocks(expr: string): {
	readonly outside: string;
	readonly selectors: string[];
} {
	const selectors: string[] = [];
	let outside = "";
	let index = 0;

	while (index < expr.length) {
		const char = expr[index];
		if (char === '"' || char === "'" || char === "`") {
			const end = findClosingQuote(expr, index, char);
			outside += expr.slice(index, end);
			index = end;
			continue;
		}
		if (char === "{") {
			const end = findClosingBrace(expr, index);
			selectors.push(expr.slice(index + 1, end - 1));
			outside += " ";
			index = end;
			continue;
		}
		outside += char;
		index++;
	}

	return { outside, selectors };
}

function findClosingQuote(text: string, start: number, quote: string): number {
	let index = start + 1;
	while (index < text.length) {
		if (text[index] === "\\" && quote !== "`") {
			index += 2;
			continue;
		}
		if (text[index] === quote) return index + 1;
		index++;
	}
	return text.length;
}

function findClosingBrace(text: string, start: number): number {
	let index = start + 1;
	while (index < text.length) {
		const char = text[index];
		if (char === '"' || char === "'" || char === "`") {
			index = findClosingQuote(text, index, char);
			continue;
		}
		if (char === "}") return index + 1;
		index++;
	}
	return text.length;
}

function extractPromqlMetricRefs(expr: string): ExtractedMetricRef[] {
	const refs: ExtractedMetricRef[] = [];
	const seen = new Set<string>();
	const addRef = (kind: "exact" | "regex", value: string) => {
		const key = `${kind}:${value}`;
		if (seen.has(key)) return;
		seen.add(key);
		refs.push({ kind, value });
	};

	const { outside, selectors } = splitSelectorBlocks(expr);
	for (const body of selectors) {
		for (const match of body.matchAll(/__name__\s*(=~|=)\s*"([^"]+)"/g)) {
			const operator = match[1];
			const pattern = match[2];
			if (!pattern) continue;
			if (operator === "=") {
				addRef("exact", pattern);
				continue;
			}
			const expanded = expandSimpleAlternation(pattern);
			if (expanded) {
				for (const name of expanded) addRef("exact", name);
			} else {
				addRef("regex", pattern);
			}
		}
	}

	const cleaned = outside
		.replaceAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`/g, " ")
		.replaceAll(/\[[^\]]*\]/g, " ")
		.replaceAll(/\$\{?[a-zA-Z0-9_]+\}?/g, " ")
		.replaceAll(
			/\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/gi,
			" ",
		);

	for (const match of cleaned.matchAll(/\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b/g)) {
		const token = match[1];
		if (!token) continue;
		const endIndex = (match.index ?? 0) + token.length;
		const nextNonSpace = cleaned.slice(endIndex).trimStart()[0];
		if (nextNonSpace === "(") continue;
		if (PROMQL_KEYWORDS.has(token.toLowerCase())) continue;
		addRef("exact", token);
	}

	return refs;
}

function collectJsonExpressions(value: unknown, expressions: string[]): void {
	if (Array.isArray(value)) {
		for (const item of value) collectJsonExpressions(item, expressions);
		return;
	}
	if (typeof value !== "object" || value === null) return;
	for (const [key, entry] of Object.entries(value)) {
		if (key === "expr" && typeof entry === "string") {
			expressions.push(entry);
		} else {
			collectJsonExpressions(entry, expressions);
		}
	}
}

function unquoteYamlScalar(rawValue: string): string {
	if (
		rawValue.startsWith('"') &&
		rawValue.endsWith('"') &&
		rawValue.length >= 2
	) {
		return rawValue.slice(1, -1).replaceAll(/\\(["\\])/g, "$1");
	}
	if (
		rawValue.startsWith("'") &&
		rawValue.endsWith("'") &&
		rawValue.length >= 2
	) {
		return rawValue.slice(1, -1).replaceAll("''", "'");
	}
	return rawValue;
}

function collectIndentedLines(
	lines: readonly string[],
	startIndex: number,
	baseIndent: number,
): { readonly collected: string[]; readonly nextIndex: number } {
	const collected: string[] = [];
	let index = startIndex;
	while (index + 1 < lines.length) {
		const next = lines[index + 1] ?? "";
		if (next.trim() === "") {
			index++;
			continue;
		}
		const nextIndent = next.length - next.trimStart().length;
		if (nextIndent <= baseIndent) break;
		collected.push(next.trim());
		index++;
	}
	return { collected, nextIndex: index };
}

function extractYamlExpressions(content: string): string[] {
	const lines = content.split(/\r?\n/);
	const expressions: string[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const match = /^(\s*)expr:\s*(.*)$/.exec(line);
		if (!match) continue;
		const baseIndent = match[1].length;
		const rawValue = match[2].trim();
		if (/^[>|][-+]?$/.test(rawValue) || rawValue.length === 0) {
			const { collected, nextIndex } = collectIndentedLines(
				lines,
				index,
				baseIndent,
			);
			index = nextIndex;
			if (collected.length > 0) expressions.push(collected.join(" "));
		} else {
			const { collected, nextIndex } = collectIndentedLines(
				lines,
				index,
				baseIndent,
			);
			index = nextIndex;
			const combined =
				collected.length > 0 ? [rawValue, ...collected].join(" ") : rawValue;
			expressions.push(unquoteYamlScalar(combined));
		}
	}
	return expressions;
}

function metricExists(
	prometheusName: string,
	definedMetrics: ReadonlySet<string>,
): boolean {
	if (definedMetrics.has(prometheusName)) return true;
	for (const suffix of PROMETHEUS_SUFFIXES) {
		if (prometheusName.endsWith(suffix)) {
			const base = prometheusName.slice(0, -suffix.length);
			if (definedMetrics.has(base)) return true;
		}
	}
	return false;
}

function regexMetricExists(
	pattern: string,
	definedMetrics: ReadonlySet<string>,
): boolean {
	let regex: RegExp;
	try {
		regex = new RegExp(`^(?:${pattern})$`);
	} catch {
		return false;
	}
	for (const metric of definedMetrics) {
		if (regex.test(metric)) return true;
		for (const suffix of PROMETHEUS_SUFFIXES) {
			if (regex.test(`${metric}${suffix}`)) return true;
		}
	}
	return false;
}

function readInfraExpressions(
	file: string,
	posixFile: string,
): { readonly expressions: string[]; readonly error?: string } {
	const content = readFileSync(file, "utf8");
	if (file.endsWith(".json")) {
		try {
			const parsed: unknown = JSON.parse(content);
			const expressions: string[] = [];
			collectJsonExpressions(parsed, expressions);
			return { expressions };
		} catch {
			return { expressions: [], error: `${posixFile}: invalid JSON` };
		}
	}
	return { expressions: extractYamlExpressions(content) };
}

export function repositoryMetricReferenceErrors(
	root = resolve(import.meta.dirname, ".."),
): string[] {
	const definedMetrics = collectDefinedMetrics(root);
	const infraFiles = [
		...walkFiles(join(root, "infra", "grafana", "dashboards"), (name) =>
			name.endsWith(".json"),
		),
		...walkFiles(
			join(root, "infra", "grafana", "provisioning", "alerting"),
			(name) => /\.ya?ml$/i.test(name),
		),
	];

	const errors: string[] = [];
	for (const file of infraFiles) {
		const posixFile = toPosixPath(relative(root, file));
		const { expressions, error } = readInfraExpressions(file, posixFile);
		if (error) {
			errors.push(error);
			continue;
		}
		const reported = new Set<string>();
		for (const expr of expressions) {
			for (const ref of extractPromqlMetricRefs(expr)) {
				if (ref.kind === "exact") {
					if (isBuiltinMetric(ref.value)) continue;
					if (metricExists(ref.value, definedMetrics)) continue;
					if (!reported.has(ref.value)) {
						reported.add(ref.value);
						errors.push(`${posixFile}: unknown metric "${ref.value}"`);
					}
				} else if (!regexMetricExists(ref.value, definedMetrics)) {
					if (!reported.has(ref.value)) {
						reported.add(ref.value);
						errors.push(
							`${posixFile}: metric pattern "${ref.value}" matches no defined metric`,
						);
					}
				}
			}
		}
	}
	return errors;
}

if (import.meta.main) {
	const rootArg = process.argv[2];
	const targetRoot = rootArg
		? resolve(rootArg)
		: resolve(import.meta.dirname, "..");
	const errors = repositoryMetricReferenceErrors(targetRoot);
	if (errors.length > 0) {
		console.error(errors.join("\n"));
		process.exitCode = 1;
	}
}
