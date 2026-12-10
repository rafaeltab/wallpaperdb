import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TestProject } from "vitest/node";

interface SlotLease {
	release(): void;
}

interface ProcessSlotState {
	activeRefs: number;
	activeLeasePromise: Promise<SlotLease> | undefined;
	workspaceFd: number | undefined;
	workspacePromise: Promise<number> | undefined;
}

const SLOT_POLL_MS = 50;
const STATE_KEY = Symbol.for("wallpaperdb.coverageSlots");

function getProcessState(): ProcessSlotState {
	const store = globalThis as Record<symbol, ProcessSlotState | undefined>;
	let state = store[STATE_KEY];
	if (!state) {
		state = {
			activeRefs: 0,
			activeLeasePromise: undefined,
			workspaceFd: undefined,
			workspacePromise: undefined,
		};
		store[STATE_KEY] = state;
	}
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

function releaseWorkspaceFd(): void {
	const state = getProcessState();
	if (state.workspaceFd !== undefined) {
		const fd = state.workspaceFd;
		state.workspaceFd = undefined;
		state.workspacePromise = undefined;
		try {
			closeSync(fd);
		} catch {}
	}
}

function isInheritedSlot(state: ProcessSlotState): boolean {
	return (
		process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED === "1" &&
		state.activeRefs === 0 &&
		!state.workspacePromise
	);
}

function resetActiveSlotState(state: ProcessSlotState): void {
	state.activeLeasePromise = undefined;
	delete process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED;
}

/** Acquires the per-workspace lock before Vite initializes caches or browser servers. */
export async function acquireWorkspaceSlot(): Promise<void> {
	const slotDir = process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
	if (!slotDir) return;
	const state = getProcessState();
	if (isInheritedSlot(state)) return;
	if (!state.workspacePromise) {
		state.workspacePromise = acquirePoolSlot(
			slotDir,
			workspacePoolName(process.cwd()),
			1,
		).then((fd) => {
			state.workspaceFd = fd;
			return fd;
		});
	}
	try {
		await state.workspacePromise;
	} catch (error) {
		state.workspacePromise = undefined;
		throw error;
	}
}

async function acquireSlots(
	slotDir: string,
	needsDocker: boolean,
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
		releaseWorkspaceFd();
	};

	try {
		if (needsDocker) {
			const dockerCapacity = parsePositiveInt(
				process.env.WALLPAPERDB_DOCKER_SLOTS,
				1,
			);
			heldFds.push(await acquirePoolSlot(slotDir, "docker", dockerCapacity));
		}
		await acquireWorkspaceSlot();
		const suiteCapacity = parsePositiveInt(
			process.env.WALLPAPERDB_SUITE_SLOTS,
			3,
		);
		heldFds.push(await acquirePoolSlot(slotDir, "suite", suiteCapacity));
		return { release };
	} catch (error) {
		release();
		throw error;
	}
}

export async function setupCoverageSlots(
	project: TestProject,
	requiresDocker: boolean,
): Promise<(() => Promise<void>) | undefined> {
	const slotDir = process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
	if (!slotDir) return undefined;
	const state = getProcessState();
	if (isInheritedSlot(state)) return undefined;

	const needsDocker = requiresDocker && !isUnitOnlyRun(project);
	state.activeRefs++;
	if (!state.activeLeasePromise) {
		process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED = "1";
		state.activeLeasePromise = acquireSlots(slotDir, needsDocker);
	}

	let lease: SlotLease;
	try {
		lease = await state.activeLeasePromise;
	} catch (error) {
		state.activeRefs--;
		if (state.activeRefs === 0) {
			resetActiveSlotState(state);
			releaseWorkspaceFd();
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
