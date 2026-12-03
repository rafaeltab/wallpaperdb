import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { atomicJson } from "./lib/mutation-checkpoint.ts";
import {
	coordinate,
	type MutationStageRunner,
} from "./lib/mutation-coordinator.ts";
import { runBounded } from "./lib/mutation-process.ts";

/** Turbo and Stryker can each put their children in separate process groups. */
function processTree(roots: number[]) {
	const rows = execFileSync("ps", ["-eo", "pid=,ppid="], {
		encoding: "utf8",
		timeout: 1000,
	})
		.trim()
		.split("\n")
		.map((row) => row.trim().split(/\s+/).map(Number));
	const processes = new Set(roots);
	for (const pid of processes)
		for (const [child, owner] of rows) if (owner === pid) processes.add(child);
	return [...processes].reverse();
}

function processStart(pid: number) {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	} catch {
		return undefined;
	}
}

function turboShutdown() {
	const owned = new Map<number, string>();
	const remember = (pid: number) => {
		try {
			const surviving = [...owned]
				.filter(([child, start]) => processStart(child) === start)
				.map(([child]) => child);
			for (const child of processTree([pid, ...surviving])) {
				if (child === pid) continue;
				const start = processStart(child);
				if (start) owned.set(child, start);
			}
		} catch (error) {
			console.warn("Could not inspect the Turbo process tree", error);
		}
	};
	return {
		onStop: remember,
		onForce(pid: number) {
			remember(pid);
			for (const [child, start] of owned) {
				if (processStart(child) !== start) continue;
				try {
					process.kill(child, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH")
						console.warn(`Could not stop mutation process ${child}`, error);
				}
			}
		},
	};
}

const executeStage: MutationStageRunner = async (request, deadline) => {
	const directory = mkdtempSync(
		join(tmpdir(), "wallpaperdb-mutation-dispatch-"),
	);
	const file = join(directory, "stage.json");
	const { root, workspace, suite } = request;
	const start = performance.now();
	try {
		atomicJson(file, {
			...request,
			signal: undefined,
			shouldCancel: undefined,
		});
		const turbo = await runBounded(
			join(request.root, "node_modules/.bin/turbo"),
			[
				"run",
				"test:mutation",
				`--filter=@wallpaperdb/${basename(request.workspace)}`,
				"--concurrency=1",
				"--",
				"--ci-stage",
				file,
			],
			{
				cwd: request.root,
				budgetMs: Math.max(1, deadline - performance.now()),
				graceMs: 60_000,
				gracefulSignal: "SIGTERM",
				...turboShutdown(),
			},
		);
		const outcome =
			turbo.outcome === "budget-exhausted" ? "ci-deadline" : turbo.outcome;
		const resultFile = `${file}.result`;
		if (existsSync(resultFile)) {
			const result: Awaited<ReturnType<MutationStageRunner>> = JSON.parse(
				readFileSync(resultFile, "utf8"),
			);
			if (outcome !== "completed" && result.summary.outcome !== "failed")
				result.summary.outcome = outcome;
			return result;
		}
		return {
			summary: {
				workspace,
				suite,
				run: join(root, workspace, "reports/mutation", suite),
				total: null,
				completed: 0,
				executed: 0,
				errors: 0,
				baselineRestored: false,
				checkpointSaved: false,
				checkpointReuseSeconds: 0,
				elapsedSeconds: (performance.now() - start) / 1000,
				outcome: outcome === "completed" ? "failed" : outcome,
				diagnostic:
					"Turbo stopped before the workspace published stage results",
			},
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
};

try {
	process.exitCode = await coordinate(executeStage);
} catch (error) {
	console.error(error);
	process.exitCode = 1;
}
