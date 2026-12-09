import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import {
	acquireDockerLease,
	defaultDockerLock,
	inspectDockerQueue,
} from "./lib/docker-queue.ts";

const args = process.argv.slice(2);
const file =
	process.env.DOCKER_VALIDATION_LOCK_FILE ||
	process.env.E2E_LOCK_FILE ||
	defaultDockerLock;
const abort = new AbortController();
let child: import("node:child_process").ChildProcess;
let interrupted: number | undefined;
let killer: string | number | NodeJS.Timeout | undefined;
let stopping: Promise<void> | undefined;
function errorCode(caught: unknown) {
	return typeof caught === "object" &&
		caught !== null &&
		"code" in caught &&
		typeof caught.code === "string"
		? caught.code
		: undefined;
}

function errorMessage(caught: unknown) {
	return caught instanceof Error ? caught.message : String(caught);
}

function errorStatus(caught: unknown) {
	return typeof caught === "object" &&
		caught !== null &&
		"status" in caught &&
		typeof caught.status === "number"
		? caught.status
		: undefined;
}

for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		interrupted = 128 + constants.signals[signal];
		abort.abort();
		const pid = child?.pid;
		if (pid === undefined) return;
		try {
			process.kill(-pid, signal);
		} catch {}
		stopping ??= new Promise<void>((resolve) => {
			killer = setTimeout(() => {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
				resolve();
			}, 5000);
			child.once("close", () => {
				try {
					process.kill(-pid, 0);
				} catch (caught) {
					if (errorCode(caught) === "ESRCH") {
						clearTimeout(killer);
						resolve();
					}
				}
			});
		});
	});
}

let lease: Awaited<ReturnType<typeof acquireDockerLease>> | undefined;
let ownedSlotDir: string | undefined;
try {
	if (args.length === 1 && args[0] === "--status") {
		const queue = inspectDockerQueue(file);
		console.log(`Docker validation queue: ${file}`);
		for (const entry of queue)
			console.log(
				`${entry.state}: ${entry.label} (${entry.workspace}, pid ${entry.pid}, queued ${entry.queuedAt})`,
			);
		if (!queue.length)
			console.log(
				"No registered validation. Legacy flock users do not publish queue metadata.",
			);
	} else {
		const separator = args.indexOf("--");
		const options = args.slice(0, separator);
		if (
			separator < 0 ||
			separator === args.length - 1 ||
			(options.length && (options.length !== 2 || options[0] !== "--label"))
		)
			throw new Error(
				"Usage: docker-validation.ts [--label name] -- command [args...] | --status",
			);
		const activeLease = await acquireDockerLease({
			file,
			timeoutSeconds:
				process.env.DOCKER_VALIDATION_TIMEOUT ??
				process.env.E2E_LOCK_TIMEOUT ??
				"900",
			label: options[1] ?? "experiment",
			signal: abort.signal,
			report: console.log,
		});
		lease = activeLease;
		let slotDir = process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
		const childEnv: NodeJS.ProcessEnv = {
			...process.env,
			WALLPAPERDB_DOCKER_LEASE_FD: "3",
			WALLPAPERDB_DOCKER_LEASE_FILE: activeLease.file,
		};
		if (!slotDir) {
			ownedSlotDir = mkdtempSync(join(tmpdir(), "wallpaperdb-slots-"));
			slotDir = ownedSlotDir;
			delete childEnv.WALLPAPERDB_COVERAGE_SLOT_INHERITED;
		}
		childEnv.WALLPAPERDB_COVERAGE_SLOT_DIR = slotDir;
		const start = Date.now();
		const [command, ...commandArgs] = args.slice(separator + 1);
		const result = await new Promise<number>((resolve, reject) => {
			child = spawn(command, commandArgs, {
				detached: true,
				stdio: ["inherit", "inherit", "inherit", activeLease.descriptor],
				env: childEnv,
			});
			child.on("error", reject);
			child.on("close", (status, signal) =>
				resolve(
					interrupted ??
						status ??
						(signal ? 128 + constants.signals[signal] : 1),
				),
			);
		});
		await stopping;
		console.log(
			`Docker validation waited ${(lease.waitedMs / 1000).toFixed(1)}s; execution ${((Date.now() - start) / 1000).toFixed(1)}s; exit ${result}.`,
		);
		process.exitCode = result;
	}
} catch (caught) {
	console.error(errorMessage(caught));
	process.exitCode = interrupted ?? errorStatus(caught) ?? 1;
} finally {
	await stopping;
	clearTimeout(killer);
	if (ownedSlotDir) rmSync(ownedSlotDir, { recursive: true, force: true });
	lease?.release();
}
