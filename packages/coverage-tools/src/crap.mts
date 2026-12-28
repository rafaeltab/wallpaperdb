import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
	calculateCrapScore,
	coverageForMethods,
	expandExplicitPaths,
	filterSourceFiles,
	parseCoverageReport,
	parseFileMethods,
} from "@wallpaperdb/crap-typescript-core";
import type { MethodDescriptor } from "@wallpaperdb/crap-typescript-core";
import config from "./crap.config.mjs";
import { workspacesWithScript } from "./inventory.mjs";
import { workspaceArguments } from "./workspace.mjs";

type Coverage = Awaited<ReturnType<typeof parseCoverageReport>>;
type MethodCoverage = ReturnType<typeof coverageForMethods>[number];

function readThreshold([mode, ...extra]: string[]) {
	assert(
		extra.length === 0 &&
			["report", "check", "complexity", "validate"].includes(mode),
		"Usage: make crap | make check-crap CRAP_THRESHOLD=<finite non-negative number>",
	);
	if (mode === "report") return null;
	const value = process.env.CRAP_THRESHOLD?.trim();
	const threshold = Number(value);
	assert(
		value && Number.isFinite(threshold) && threshold >= 0,
		"Usage: make check-crap CRAP_THRESHOLD=<finite non-negative number> (an explicit threshold is required)",
	);
	return threshold;
}

function effectiveCoverage(
	method: MethodDescriptor,
	attribution: MethodCoverage,
) {
	if (attribution.coverage.status === "unknown") return 0;
	// V8 also emits function-entry blocks as branches. A function with no branch
	// syntax uses statements alone, regardless of those synthetic branch counters.
	const metrics = [attribution.statementCoverage];
	if (method.expectsBranchCoverage) metrics.push(attribution.branchCoverage);
	const applicable = metrics.filter(({ status }) => status !== "structural_na");
	// Missing applicable measurements are zero, even if another metric is known.
	return applicable.length === 0
		? 0
		: Math.min(...applicable.map(({ percent }) => percent ?? 0));
}

async function analyze(root: string, files: string[], coverage: Coverage) {
	const rows = [];
	for (const file of files) {
		const methods = await parseFileMethods(file);
		// The core parser keys its map with normalized, case-insensitive paths.
		const attributed = coverageForMethods(
			methods,
			coverage.get(file.replaceAll("\\", "/").toLowerCase()),
		);
		for (const [index, method] of methods.entries()) {
			const percent = effectiveCoverage(method, attributed[index]);
			const score = calculateCrapScore(method.complexity, percent);
			assert(
				score !== null && Number.isFinite(score),
				`Invalid score: ${file}:${method.startLine}`,
			);
			rows.push({
				location: `${path.relative(root, file)}:${method.startLine}`,
				name: method.displayName,
				complexity: method.complexity,
				percent,
				score,
			});
		}
	}
	assert(rows.length > 0, "No in-scope functions found");
	return rows.sort(
		(a, b) =>
			b.score - a.score ||
			a.location.localeCompare(b.location) ||
			a.name.localeCompare(b.name),
	);
}

async function sourceFiles(root: string, workspace: string) {
	const candidates = await expandExplicitPaths(root, [
		path.join(workspace, config.sourceDirectory),
	]);
	const { files } = await filterSourceFiles(
		root,
		candidates,
		config.sourceExclusions,
	);
	assert(
		files.length > 0,
		`No in-scope source files found in ${path.relative(root, workspace)}`,
	);
	return files;
}

/** Full coverage lowers a CRAP score to the complexity, so no test can save these functions. */
async function checkComplexity(root: string, threshold: number) {
	const rows = [];
	for (const { directory } of await workspacesWithScript(root, "check-crap")) {
		for (const file of await sourceFiles(root, path.join(root, directory))) {
			for (const method of await parseFileMethods(file)) {
				const location = `${path.relative(root, file)}:${method.startLine}`;
				rows.push({ ...method, location });
			}
		}
	}
	assert(rows.length > 0, "No in-scope functions found");
	const selected = rows
		.filter(({ complexity }) => complexity > threshold)
		.sort((a, b) => b.complexity - a.complexity);
	if (selected.length > 0) {
		const lines = selected.map(
			({ complexity, location, displayName }) =>
				`${complexity}\t${location}\t${displayName}`,
		);
		process.stdout.write(
			`${["Complexity\tLocation\tFunction", ...lines].join("\n")}\n`,
		);
	}
	console.error(
		`Complexity: ${selected.length} of ${rows.length} functions exceed ${threshold}.`,
	);
	if (selected.length > 0) {
		console.error(
			"No amount of coverage brings these functions within the CRAP limit. Reduce their complexity.",
		);
		process.exitCode = 1;
	}
}

async function main() {
	const { root, args } = workspaceArguments(process.argv.slice(2));
	const threshold = readThreshold(args);
	if (args[0] === "validate") return;
	if (args[0] === "complexity" && threshold !== null)
		return checkComplexity(root, threshold);

	const files = await sourceFiles(root, process.cwd());
	const coverage = await parseCoverageReport(
		"coverage/workspace/coverage-final.json",
		root,
	);
	const rows = await analyze(root, files, coverage);
	const selected =
		threshold === null ? rows : rows.filter(({ score }) => score > threshold);
	if (selected.length > 0) {
		const header = "CRAP\tComplexity\tCoverage\tLocation\tFunction";
		const lines = selected.map(
			({ score, complexity, percent, location, name }) =>
				`${score.toFixed(3)}\t${complexity}\t${percent.toFixed(2)}%\t${location}\t${name}`,
		);
		const report = `${[header, ...lines].join("\n")}\n`;
		if (threshold === null) await writeFile("coverage/crap.tsv", report);
		process.stdout.write(report);
	}
	if (threshold !== null) {
		console.error(
			`CRAP: ${selected.length} of ${rows.length} functions exceed ${threshold}.`,
		);
		const nearMisses = selected.filter(
			({ score }) => score - threshold < NEAR_MISS_MARGIN,
		).length;
		if (nearMisses > 0) console.error(nearMissGuidance(nearMisses, threshold));
		if (selected.length > 0) process.exitCode = 1;
	}
}

const NEAR_MISS_MARGIN = 0.1;

/** Scores are compared unrounded on purpose; a near miss is fixed in the code, not the check. */
function nearMissGuidance(count: number, threshold: number) {
	const [subject, pronoun] =
		count === 1
			? ["1 function exceeds", "its"]
			: [`${count} functions exceed`, "their"];
	return `CRAP: ${subject} ${threshold} by less than ${NEAR_MISS_MARGIN}. A near miss can come from floating-point rounding: complexity 9 at two-thirds coverage is shown as 12.000 but computes to 12.000000000000004. The check compares unrounded scores by design, so lower ${pronoun} CRAP further by reducing complexity or covering the remaining branches.`;
}

main().catch((error: unknown) => {
	console.error(
		`CRAP error: ${error instanceof Error ? error.message : String(error)}`,
	);
	process.exitCode = 1;
});
