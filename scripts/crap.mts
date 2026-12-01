#!/usr/bin/env -S tsx
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	calculateCrapScore,
	coverageForMethods,
	expandExplicitPaths,
	filterSourceFiles,
	parseCoverageReport,
	parseFileMethods,
} from "@wallpaperdb/crap-typescript-core";
import type { MethodDescriptor } from "@wallpaperdb/crap-typescript-core";
import config from "../crap.config.mts";

type Coverage = Awaited<ReturnType<typeof parseCoverageReport>>;
type MethodCoverage = ReturnType<typeof coverageForMethods>[number];

const root = fileURLToPath(new URL("../", import.meta.url));

function readThreshold() {
	const [mode, ...extra] = process.argv.slice(2);
	assert(
		extra.length === 0 && ["report", "check", "validate"].includes(mode),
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

async function analyze(files: string[], coverage: Coverage) {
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

async function main() {
	const threshold = readThreshold();
	if (process.argv[2] === "validate") return;

	const candidates = await expandExplicitPaths(root, [
		path.join(process.cwd(), config.sourceDirectory),
	]);
	const { files } = await filterSourceFiles(
		root,
		candidates,
		config.sourceExclusions,
	);
	assert(files.length > 0, "No in-scope source files found");
	const coverage = await parseCoverageReport(
		"coverage/workspace/coverage-final.json",
		root,
	);
	const rows = await analyze(files, coverage);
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
		if (selected.length > 0) process.exitCode = 1;
	}
}

main().catch((error: unknown) => {
	console.error(
		`CRAP error: ${error instanceof Error ? error.message : String(error)}`,
	);
	process.exitCode = 1;
});
