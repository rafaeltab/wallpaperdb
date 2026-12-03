import {
	readFileSync,
	writeFileSync,
	renameSync,
	type PathLike,
} from "node:fs";
import { relative } from "node:path";
import { mutationId } from "./mutation-results.ts";
import { strykerPlugins as vitestPlugins } from "@stryker-mutator/vitest-runner";
import { timeMutationRunner } from "./mutation-timings.ts";
import { SurvivorShortlist } from "./mutation-survivors.ts";
import type { MutationReport, Mutant } from "./mutation-types.ts";

const atomic = (file: PathLike | undefined, value: unknown) => {
	if (!file) return;
	writeFileSync(`${file}.tmp`, JSON.stringify(value));
	renameSync(`${file}.tmp`, file);
};

class ProgressReporter {
	static inject = [];
	start = performance.now();
	progress: {
		total: number | null;
		completed: number;
		executed: number;
		reused: number;
		errors: number;
		selectedTests: number;
		deferred: number;
		startupAndCoverageSeconds?: number;
		incrementalAnalysisAndSelectionSeconds?: number;
		diagnostic?: string;
	} = {
		total: null,
		completed: 0,
		executed: 0,
		reused: 0,
		errors: 0,
		selectedTests: 0,
		deferred: 0,
	};
	runIds = new Set();
	shortlist = process.env.WALLPAPERDB_MUTATION_SURVIVORS
		? new SurvivorShortlist(
				JSON.parse(
					readFileSync(process.env.WALLPAPERDB_MUTATION_SURVIVORS, "utf8"),
				),
			)
		: undefined;
	files: MutationReport["files"] = {};
	planningStart: number | undefined;
	save() {
		atomic(process.env.WALLPAPERDB_MUTATION_PROGRESS, {
			...this.progress,
			survivorIds: this.shortlist?.ids,
		});
	}
	onDryRunCompleted() {
		this.planningStart = performance.now();
		this.progress.startupAndCoverageSeconds =
			(performance.now() - this.start) / 1000;
	}
	onMutationTestingPlanReady({
		mutantPlans,
	}: {
		mutantPlans: {
			plan: string;
			mutant: import("./mutation-types.ts").Mutant & { fileName: string };
			runOptions: { testFilter?: string[] };
		}[];
	}) {
		if (this.planningStart !== undefined)
			this.progress.incrementalAnalysisAndSelectionSeconds =
				(performance.now() - this.planningStart) / 1000;
		try {
			const gatePath = process.env.WALLPAPERDB_MUTATION_GATE;
			const gate = gatePath
				? new Set(JSON.parse(readFileSync(gatePath, "utf8")))
				: null;
			const report: import("./mutation-types.ts").MutationReport = {
				schemaVersion: "1.0",
				files: {},
				testFiles: {},
			};
			for (const plan of mutantPlans) {
				if (!["Run", "EarlyResult"].includes(plan.plan))
					throw new Error("Unsupported Stryker plan shape");
				const { mutant } = plan;
				const name = relative(process.cwd(), mutant.fileName).replaceAll(
					"\\",
					"/",
				);
				report.files[name] ??= {
					source: readFileSync(mutant.fileName, "utf8"),
					mutants: [],
				};
				const file = report.files[name];
				const location = Object.fromEntries(
					(["start", "end"] as const).map((end) => [
						end,
						{
							line: mutant.location[end].line + 1,
							column: mutant.location[end].column + 1,
						},
					]),
				);
				const identity = {
					...mutant,
					location:
						location as import("./mutation-types.ts").Mutant["location"],
				};
				const { fileName: _fileName, ...portable } = identity;
				file.mutants.push({ ...portable, status: "Pending" });
				if (gate && !gate.has(mutationId(name, file.source, identity))) {
					// Stryker 10 passes this plan array directly to its executor. Keep its
					// native coverage-selected plans intact for every eligible mutation.
					plan.plan = "EarlyResult";
					plan.mutant = {
						...mutant,
						status: "Ignored",
						statusReason: "Deferred by unit stage",
					};
					this.progress.deferred++;
				} else if (
					plan.plan === "Run" &&
					plan.runOptions.testFilter?.length !== 0
				) {
					this.runIds.add(mutant.id);
					this.progress.selectedTests +=
						plan.runOptions.testFilter?.length ?? 0;
				} else if (plan.plan === "EarlyResult") this.progress.reused++;
			}
			this.progress.total = mutantPlans.length;
			if (this.shortlist) this.files = report.files;
			atomic(process.env.WALLPAPERDB_MUTATION_PLAN, report);
		} catch (caught) {
			const error = caught as NodeJS.ErrnoException & { status?: number };
			// Reporter exceptions are normally swallowed by Stryker. Fail closed and
			// leave an explicit error for the coordinator instead of running ungated.
			mutantPlans.splice(0);
			this.progress.errors++;
			this.progress.diagnostic = error.message;
		}
		this.save();
	}
	onMutantTested(result: Mutant & { fileName: string }) {
		this.progress.completed++;
		if (this.runIds.has(result.id)) this.progress.executed++;
		if (result.status === "RuntimeError") this.progress.errors++;
		let reachedLimit = false;
		if (this.shortlist && ["Survived", "NoCoverage"].includes(result.status)) {
			const file = relative(process.cwd(), result.fileName).replaceAll(
				"\\",
				"/",
			);
			reachedLimit = this.shortlist.consider({
				...result,
				file,
				id: mutationId(file, this.files[file].source, result),
			});
		}
		this.save();
		if (reachedLimit && process.env.WALLPAPERDB_MUTATION_SURVIVOR_STOP) {
			writeFileSync(process.env.WALLPAPERDB_MUTATION_SURVIVOR_STOP, "");
			// The native handler saves incremental evidence before the bounded process exits.
			process.kill(process.pid, "SIGINT");
		}
	}
}
const vitestPlugin = vitestPlugins.find(
	(plugin) => plugin.kind === "TestRunner" && plugin.name === "vitest",
);
if (!vitestPlugin)
	throw new Error("Stryker Vitest runner plugin is unavailable");
const { factory: vitestFactory } = vitestPlugin;
function timedVitestFactory(
	injector: NonNullable<Parameters<typeof vitestFactory>[0]>,
) {
	return timeMutationRunner(vitestFactory(injector));
}
timedVitestFactory.inject = (
	vitestFactory as typeof vitestFactory & { inject: string[] }
).inject;
export const strykerPlugins = [
	{
		kind: "TestRunner",
		name: "checkpoint-vitest",
		factory: timedVitestFactory,
	},
	{
		kind: "Reporter",
		name: "checkpoint-progress",
		injectableClass: ProgressReporter,
	},
];
