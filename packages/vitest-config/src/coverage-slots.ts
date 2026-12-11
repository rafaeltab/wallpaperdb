import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TestProject } from "vitest/node";

export type DockerSlotMode =
	| "none"
	| "integration"
	| "exclusive-integration"
	| "always";

interface SlotLease {
	release(): void;
}

interface ProcessSlotState {
	activeRefs: number;
	activeLeasePromise: Promise<SlotLease> | undefined;
}

const SLOT_POLL_MS = 50;
const STATE_KEY = Symbol.for("wallpaperdb.coverageSlots");

function isProcessSlotState(value: unknown): value is ProcessSlotState {
	return (
		typeof value === "object" &&
		value !== null &&
		"activeRefs" in value &&
		typeof value.activeRefs === "number"
	);
}

function getProcessState(): ProcessSlotState {
	const existing: unknown = Reflect.get(globalThis, STATE_KEY);
	if (isProcessSlotState(existing)) return existing;
	const state: ProcessSlotState = {
		activeRefs: 0,
		activeLeasePromise: undefined,
	};
	Reflect.set(globalThis, STATE_KEY, state);
	return state;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
	if (!value || !/^\d+$/.test(value)) return fallback;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

function isUnitOnlyRun(project: TestProject): boolean {
	const tagsFilter =
		project.config.tagsFilter ?? project.vitest?.config.tagsFilter;
	return (
		Array.isArray(tagsFilter) &&
		tagsFilter.length > 0 &&
		tagsFilter.every((tag) => tag === "boundary/unit")
	);
}

function isUnitOnlyArgv(argv: readonly string[] = process.argv): boolean {
	const filters: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--tags-filter" || arg === "--tagsFilter") {
			const next = argv[index + 1];
			if (next) filters.push(next);
		} else if (arg.startsWith("--tags-filter=")) {
			filters.push(arg.slice("--tags-filter=".length));
		} else if (arg.startsWith("--tagsFilter=")) {
			filters.push(arg.slice("--tagsFilter=".length));
		}
	}
	return filters.length > 0 && filters.every((tag) => tag === "boundary/unit");
}

function workspacePoolName(cwd: string): string {
	const hash = createHash("sha256")
		.update(resolve(cwd))
		.digest("hex")
		.slice(0, 16);
	return `workspace-${hash}`;
}

function openSlotFile(path: string): number {
	return openSync(path, constants.O_CREAT | constants.O_RDWR, 0o600);
}

async function flockBlocking(fd: number): Promise<void> {
	await new Promise<void>((resolvePromise, reject) => {
		const child = spawn("flock", ["3"], {
			stdio: ["ignore", "ignore", "pipe", fd],
		});
		let stderr = "";
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr = (stderr + chunk.toString()).slice(0, 4096);
		});
		child.once("error", reject);
		child.once("close", (status, signal) => {
			if (status === 0) resolvePromise();
			else
				reject(
					new Error(
						`Coverage slot flock failed: ${stderr || signal || status}`,
					),
				);
		});
	});
}

function tryFlock(fd: number): boolean {
	const result = spawnSync("flock", ["-E", "75", "-n", "3"], {
		stdio: ["ignore", "ignore", "pipe", fd],
		encoding: "utf8",
	});
	if (result.error) throw result.error;
	if (result.status === 0) return true;
	if (result.status === 75) return false;
	throw new Error(
		`Coverage slot flock failed: ${result.stderr || result.signal || result.status}`,
	);
}

async function acquirePoolSlot(
	slotDir: string,
	pool: string,
	capacity: number,
): Promise<number> {
	if (capacity === 1) {
		const fd = openSlotFile(join(slotDir, `${pool}-0.lock`));
		try {
			await flockBlocking(fd);
			return fd;
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	}

	while (true) {
		for (let index = 0; index < capacity; index++) {
			const fd = openSlotFile(join(slotDir, `${pool}-${index}.lock`));
			try {
				if (tryFlock(fd)) return fd;
			} catch (error) {
				closeSync(fd);
				throw error;
			}
			closeSync(fd);
		}
		await delay(SLOT_POLL_MS);
	}
}

function isInheritedSlot(state: ProcessSlotState): boolean {
	return (
		process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED === "1" &&
		state.activeRefs === 0 &&
		!state.activeLeasePromise
	);
}

function resetActiveSlotState(state: ProcessSlotState): void {
	state.activeLeasePromise = undefined;
	delete process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED;
}

function resolveSlotRequirements(
	dockerMode: DockerSlotMode,
	unitOnly: boolean,
): { needsDocker: boolean; exclusive: boolean } {
	if (dockerMode === "always") {
		return { needsDocker: true, exclusive: false };
	}
	if (dockerMode === "exclusive-integration" && !unitOnly) {
		return { needsDocker: true, exclusive: true };
	}
	if (dockerMode === "integration" && !unitOnly) {
		return { needsDocker: true, exclusive: false };
	}
	return { needsDocker: false, exclusive: false };
}

async function acquireAllPoolSlots(
	slotDir: string,
	pool: string,
	capacity: number,
	heldFds: number[],
): Promise<void> {
	for (let index = 0; index < capacity; index++) {
		const fd = openSlotFile(join(slotDir, `${pool}-${index}.lock`));
		try {
			await flockBlocking(fd);
			heldFds.push(fd);
		} catch (error) {
			closeSync(fd);
			throw error;
		}
	}
}

async function acquireSlots(
	slotDir: string,
	needsDocker: boolean,
	exclusive: boolean,
): Promise<SlotLease> {
	const heldFds: number[] = [];
	const release = () => {
		while (heldFds.length > 0) {
			const fd = heldFds.pop();
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {}
			}
		}
	};

	try {
		if (needsDocker) {
			const dockerCapacity = parsePositiveInt(
				process.env.WALLPAPERDB_DOCKER_SLOTS,
				1,
			);
			heldFds.push(await acquirePoolSlot(slotDir, "docker", dockerCapacity));
		}
		heldFds.push(
			await acquirePoolSlot(slotDir, workspacePoolName(process.cwd()), 1),
		);
		const suiteCapacity = parsePositiveInt(
			process.env.WALLPAPERDB_SUITE_SLOTS,
			2,
		);
		if (exclusive) {
			await acquireAllPoolSlots(slotDir, "suite", suiteCapacity, heldFds);
		} else {
			heldFds.push(await acquirePoolSlot(slotDir, "suite", suiteCapacity));
		}
		return { release };
	} catch (error) {
		release();
		throw error;
	}
}

/**
 * Acquires coverage slots before Vite starts caches or browser servers.
 * Chromium browser suites also take the docker slot so Linux Docker veth/bridge
 * interface events cannot abort in-flight browser fetches with ERR_NETWORK_CHANGED.
 */
export async function acquirePreViteSlots(
	dockerMode: DockerSlotMode = "none",
): Promise<void> {
	const slotDir = process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
	if (!slotDir) return;
	const state = getProcessState();
	if (isInheritedSlot(state)) return;
	const { needsDocker, exclusive } = resolveSlotRequirements(
		dockerMode,
		isUnitOnlyArgv(),
	);
	if (!state.activeLeasePromise) {
		process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED = "1";
		state.activeLeasePromise = acquireSlots(slotDir, needsDocker, exclusive);
	}
	try {
		await state.activeLeasePromise;
	} catch (error) {
		if (state.activeRefs === 0) {
			resetActiveSlotState(state);
		}
		throw error;
	}
}

export async function setupCoverageSlots(
	project: TestProject,
	dockerMode: DockerSlotMode,
): Promise<(() => Promise<void>) | undefined> {
	const slotDir = process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
	if (!slotDir) return undefined;
	const state = getProcessState();
	if (isInheritedSlot(state)) return undefined;

	const { needsDocker, exclusive } = resolveSlotRequirements(
		dockerMode,
		isUnitOnlyRun(project),
	);
	state.activeRefs++;
	if (!state.activeLeasePromise) {
		process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED = "1";
		state.activeLeasePromise = acquireSlots(slotDir, needsDocker, exclusive);
	}

	let lease: SlotLease;
	try {
		lease = await state.activeLeasePromise;
	} catch (error) {
		state.activeRefs--;
		if (state.activeRefs === 0) {
			resetActiveSlotState(state);
		}
		throw error;
	}

	return async () => {
		state.activeRefs--;
		if (state.activeRefs === 0) {
			resetActiveSlotState(state);
			lease.release();
		}
	};
}
