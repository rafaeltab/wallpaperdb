import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, type TestContext } from "vitest";
import {
	defineBrowserConfig,
	defineNativeConfig,
	defineWebConfig,
} from "../src/index.ts";

const detail = {
	tags: [
		"scope/detail",
		"boundary/unit",
		"type/functional",
		"technique/example-based",
	],
};

const coverageSlotsUrl = new URL("../dist/coverage-slots.js", import.meta.url)
	.href;
const suiteSetupPath = fileURLToPath(
	new URL("../src/coverage-slots-setup.js", import.meta.url),
);
const dockerSetupPath = fileURLToPath(
	new URL("../src/coverage-docker-slots-setup.js", import.meta.url),
);

function withSlotDirEnv<T>(value: string | undefined, run: () => T): T {
	const previous = process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
	if (value === undefined) {
		delete process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
	} else {
		process.env.WALLPAPERDB_COVERAGE_SLOT_DIR = value;
	}
	try {
		return run();
	} finally {
		if (previous === undefined) {
			delete process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
		} else {
			process.env.WALLPAPERDB_COVERAGE_SLOT_DIR = previous;
		}
	}
}

function createTempDir(t: TestContext, prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path)) {
		if (Date.now() >= deadline) {
			throw new Error(`Timed out waiting for ${path}`);
		}
		await delay(20);
	}
}

interface SlotHolder {
	readyPath: string;
	release(): void;
	done: Promise<{ status: number | null; stderr: string }>;
}

function spawnSlotHolder(
	t: TestContext,
	options: {
		slotDir: string;
		cwd: string;
		docker: boolean;
		tagsFilter?: string[];
		dockerSlots?: number;
		suiteSlots?: number;
		preAcquireWorkspace?: boolean;
		markerDir: string;
		name: string;
	},
): SlotHolder {
	const readyPath = join(options.markerDir, `${options.name}.ready`);
	const releasePath = join(options.markerDir, `${options.name}.release`);
	const script = `
		import { existsSync, writeFileSync } from "node:fs";
		import { setTimeout as delay } from "node:timers/promises";
		import { acquireWorkspaceSlot, setupCoverageSlots } from ${JSON.stringify(coverageSlotsUrl)};

		const project = {
			config: { tagsFilter: ${JSON.stringify(options.tagsFilter)} },
			vitest: { config: { tagsFilter: ${JSON.stringify(options.tagsFilter)} } },
		};
		if (${JSON.stringify(Boolean(options.preAcquireWorkspace))}) {
			await acquireWorkspaceSlot();
		}
		const teardown = await setupCoverageSlots(project, ${JSON.stringify(options.docker)});
		writeFileSync(${JSON.stringify(readyPath)}, String(process.pid));
		while (!existsSync(${JSON.stringify(releasePath)})) {
			await delay(20);
		}
		if (teardown) await teardown();
	`;

	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.WALLPAPERDB_COVERAGE_SLOT_INHERITED;
	env.WALLPAPERDB_COVERAGE_SLOT_DIR = options.slotDir;
	if (options.dockerSlots !== undefined) {
		env.WALLPAPERDB_DOCKER_SLOTS = String(options.dockerSlots);
	}
	if (options.suiteSlots !== undefined) {
		env.WALLPAPERDB_SUITE_SLOTS = String(options.suiteSlots);
	}

	const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
		cwd: options.cwd,
		env,
		stdio: ["ignore", "ignore", "pipe"],
	});

	let stderr = "";
	let exited = false;
	child.stderr?.on("data", (chunk: Buffer | string) => {
		stderr += chunk.toString();
	});

	const done = new Promise<{ status: number | null; stderr: string }>(
		(resolve, reject) => {
			child.once("error", (error) => {
				exited = true;
				reject(error);
			});
			child.once("close", (status) => {
				exited = true;
				resolve({ status, stderr });
			});
		},
	);

	t.onTestFinished(async () => {
		if (exited) return;
		try {
			child.kill("SIGTERM");
		} catch {}
		await Promise.race([done.catch(() => {}), delay(500)]);
		if (!exited) {
			try {
				child.kill("SIGKILL");
			} catch {}
			await done.catch(() => {});
		}
	});

	return {
		readyPath,
		release: () => writeFileSync(releasePath, "go"),
		done,
	};
}

describe("coverage slot configuration wiring", detail, () => {
	it("omits slot hooks when WALLPAPERDB_COVERAGE_SLOT_DIR is unset", () => {
		withSlotDirEnv(undefined, () => {
			const native = defineNativeConfig({ test: { name: "plain" } });
			expect(native.test?.globalSetup).toBeUndefined();
			expect(native.plugins).toBeUndefined();
		});
	});

	it("prepends docker globalSetup on root and projects without adding the pre-Vite workspace plugin", () => {
		withSlotDirEnv("/tmp/slot-config-test", () => {
			const dockerConfig = defineNativeConfig(
				{
					test: {
						name: "gateway",
						projects: [
							{
								extends: true,
								test: {
									name: "gateway-node",
									globalSetup: ["./dist/compiled/test/search-global-setup.js"],
								},
							},
							{
								extends: true,
								test: { name: "gateway-instrumentation" },
							},
						],
					},
				},
				{ docker: true },
			);
			expect(dockerConfig.test?.globalSetup).toEqual([dockerSetupPath]);
			const projects = (dockerConfig.test?.projects ?? []) as Array<{
				test?: { globalSetup?: string[] };
			}>;
			const [nodeProject, instProject] = projects;
			expect(nodeProject.test?.globalSetup).toEqual([
				dockerSetupPath,
				"./dist/compiled/test/search-global-setup.js",
			]);
			expect(instProject.test?.globalSetup).toBeUndefined();
			expect(dockerConfig.plugins).toBeUndefined();
		});
	});

	it("wires suite globalSetup and enforce-pre workspace plugin for non-docker native configs", () => {
		withSlotDirEnv("/tmp/slot-config-test", () => {
			const nonDockerNative = defineNativeConfig({ test: { name: "factory" } });
			expect(nonDockerNative.test?.globalSetup).toEqual([suiteSetupPath]);
			const plugin = (
				nonDockerNative.plugins as Array<{ name?: string; enforce?: string }>
			)[0];
			expect(plugin).toMatchObject({
				name: "wallpaperdb-workspace-slot",
				enforce: "pre",
			});
		});
	});

	it("wires suite globalSetup and enforce-pre workspace plugin for web configs", () => {
		withSlotDirEnv("/tmp/slot-config-test", () => {
			const webConfig = defineWebConfig({ test: { name: "web" } }) as {
				test?: { globalSetup?: string[] };
				plugins?: Array<{ name?: string; enforce?: string }>;
			};
			expect(webConfig.test?.globalSetup).toEqual([suiteSetupPath]);
			expect(webConfig.plugins?.[0]).toMatchObject({
				name: "wallpaperdb-workspace-slot",
				enforce: "pre",
			});
		});
	});

	it("wires suite globalSetup and enforce-pre workspace plugin for browser configs", () => {
		withSlotDirEnv("/tmp/slot-config-test", () => {
			const browserConfig = defineBrowserConfig({
				test: { browser: { enabled: true } },
			}) as {
				test?: { globalSetup?: string[] };
				plugins?: Array<{ name?: string; enforce?: string }>;
			};
			expect(browserConfig.test?.globalSetup).toEqual([suiteSetupPath]);
			expect(browserConfig.plugins?.[0]).toMatchObject({
				name: "wallpaperdb-workspace-slot",
				enforce: "pre",
			});
		});
	});
});

describe("coverage slot flock coordination", detail, () => {
	it("serializes docker integration runs while allowing unit-only runs to bypass the docker slot", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-docker-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		const wsC = join(root, "ws-c");
		for (const dir of [slotDir, markers, wsA, wsB, wsC]) {
			mkdirSync(dir, { recursive: true });
		}

		const first = spawnSlotHolder(t, {
			slotDir,
			cwd: wsA,
			docker: true,
			tagsFilter: ["boundary/integration"],
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "docker-1",
		});
		await waitForFile(first.readyPath);

		const second = spawnSlotHolder(t, {
			slotDir,
			cwd: wsB,
			docker: true,
			tagsFilter: ["boundary/integration"],
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "docker-2",
		});

		const unitBypass = spawnSlotHolder(t, {
			slotDir,
			cwd: wsC,
			docker: true,
			tagsFilter: ["boundary/unit"],
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "unit-bypass",
		});

		await waitForFile(unitBypass.readyPath);
		expect(existsSync(second.readyPath)).toBe(false);

		first.release();
		await waitForFile(second.readyPath);
		unitBypass.release();
		second.release();

		const results = await Promise.all([
			first.done,
			second.done,
			unitBypass.done,
		]);
		for (const result of results) {
			expect(result.status, result.stderr).toBe(0);
		}
	});

	it("serializes concurrent runs in the same workspace through acquireWorkspaceSlot -> setupCoverageSlots handoff and releases on teardown", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-workspace-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		for (const dir of [slotDir, markers, wsA, wsB]) {
			mkdirSync(dir, { recursive: true });
		}

		const first = spawnSlotHolder(t, {
			slotDir,
			cwd: wsA,
			docker: false,
			suiteSlots: 3,
			preAcquireWorkspace: true,
			markerDir: markers,
			name: "ws-a-1",
		});
		await waitForFile(first.readyPath);

		const sameWs = spawnSlotHolder(t, {
			slotDir,
			cwd: wsA,
			docker: false,
			suiteSlots: 3,
			preAcquireWorkspace: true,
			markerDir: markers,
			name: "ws-a-2",
		});
		const otherWs = spawnSlotHolder(t, {
			slotDir,
			cwd: wsB,
			docker: false,
			suiteSlots: 3,
			preAcquireWorkspace: true,
			markerDir: markers,
			name: "ws-b-1",
		});

		await waitForFile(otherWs.readyPath);
		expect(existsSync(sameWs.readyPath)).toBe(false);

		first.release();
		await waitForFile(sameWs.readyPath);
		otherWs.release();
		sameWs.release();

		const results = await Promise.all([first.done, sameWs.done, otherWs.done]);
		for (const result of results) {
			expect(result.status, result.stderr).toBe(0);
		}
	});

	it("bounds total active suites and lets a real nested child process bypass re-acquisition via inherited env", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-suite-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		const wsC = join(root, "ws-c");
		for (const dir of [slotDir, markers, wsA, wsB, wsC]) {
			mkdirSync(dir, { recursive: true });
		}

		const first = spawnSlotHolder(t, {
			slotDir,
			cwd: wsA,
			docker: false,
			suiteSlots: 2,
			markerDir: markers,
			name: "suite-1",
		});
		await waitForFile(first.readyPath);

		const nestedDonePath = join(markers, "nested.done");
		const parentReadyPath = join(markers, "parent.ready");
		const parentReleasePath = join(markers, "parent.release");
		const parentScript = `
			import { spawnSync } from "node:child_process";
			import { existsSync, writeFileSync } from "node:fs";
			import { setTimeout as delay } from "node:timers/promises";
			import { setupCoverageSlots } from ${JSON.stringify(coverageSlotsUrl)};

			const project = { config: {}, vitest: { config: {} } };
			const teardown = await setupCoverageSlots(project, false);
			writeFileSync(${JSON.stringify(parentReadyPath)}, process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED ?? "");
			while (!existsSync(${JSON.stringify(parentReleasePath)})) {
				await delay(20);
			}
			const nestedScript = \`
				import { writeFileSync } from "node:fs";
				import { acquireWorkspaceSlot, setupCoverageSlots } from \${JSON.stringify(${JSON.stringify(coverageSlotsUrl)})};
				await acquireWorkspaceSlot();
				const nestedTeardown = await setupCoverageSlots({ config: {}, vitest: { config: {} } }, true);
				if (nestedTeardown !== undefined) process.exit(2);
				writeFileSync(\${JSON.stringify(${JSON.stringify(nestedDonePath)})}, "ok");
			\`;
			const child = spawnSync(process.execPath, ["--input-type=module", "-e", nestedScript], {
				cwd: ${JSON.stringify(wsB)},
				env: process.env,
				encoding: "utf8",
			});
			if (child.status !== 0) {
				console.error(child.stderr);
				process.exit(child.status ?? 1);
			}
			if (teardown) await teardown();
		`;
		const parentEnv: NodeJS.ProcessEnv = { ...process.env };
		delete parentEnv.WALLPAPERDB_COVERAGE_SLOT_INHERITED;
		parentEnv.WALLPAPERDB_COVERAGE_SLOT_DIR = slotDir;
		parentEnv.WALLPAPERDB_SUITE_SLOTS = "2";
		const parentChild = spawn(
			process.execPath,
			["--input-type=module", "-e", parentScript],
			{ cwd: wsB, env: parentEnv, stdio: ["ignore", "ignore", "pipe"] },
		);
		let parentStderr = "";
		let parentExited = false;
		parentChild.stderr?.on("data", (chunk: Buffer | string) => {
			parentStderr += chunk.toString();
		});
		const parentDone = new Promise<{ status: number | null; stderr: string }>(
			(resolve, reject) => {
				parentChild.once("error", (error) => {
					parentExited = true;
					reject(error);
				});
				parentChild.once("close", (status) => {
					parentExited = true;
					resolve({ status, stderr: parentStderr });
				});
			},
		);
		t.onTestFinished(async () => {
			if (parentExited) return;
			try {
				parentChild.kill("SIGTERM");
			} catch {}
			await Promise.race([parentDone.catch(() => {}), delay(500)]);
			if (!parentExited) {
				try {
					parentChild.kill("SIGKILL");
				} catch {}
				await parentDone.catch(() => {});
			}
		});

		await waitForFile(parentReadyPath);
		expect(readFileSync(parentReadyPath, "utf8")).toBe("1");

		const third = spawnSlotHolder(t, {
			slotDir,
			cwd: wsC,
			docker: false,
			suiteSlots: 2,
			markerDir: markers,
			name: "suite-3",
		});

		writeFileSync(parentReleasePath, "go");
		await waitForFile(nestedDonePath);
		expect(readFileSync(nestedDonePath, "utf8")).toBe("ok");

		const parentResult = await parentDone;
		expect(parentResult.status, parentResult.stderr).toBe(0);

		await waitForFile(third.readyPath);
		first.release();
		third.release();

		const results = await Promise.all([first.done, third.done]);
		for (const result of results) {
			expect(result.status, result.stderr).toBe(0);
		}
	});

	it("ref-counts multi-project setupCoverageSlots calls and releases slots only on final teardown", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-multiproject-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		for (const dir of [slotDir, markers, wsA, wsB]) {
			mkdirSync(dir, { recursive: true });
		}

		const afterFirstTeardownPath = join(markers, "after-first-teardown");
		const secondReleasePath = join(markers, "release-second");
		const finalEnvPath = join(markers, "final-env");
		const script = `
			import { existsSync, writeFileSync } from "node:fs";
			import { setTimeout as delay } from "node:timers/promises";
			import { setupCoverageSlots } from ${JSON.stringify(coverageSlotsUrl)};

			const project = {
				config: { tagsFilter: ["boundary/integration"] },
				vitest: { config: { tagsFilter: ["boundary/integration"] } },
			};
			const [teardown1, teardown2] = await Promise.all([
				setupCoverageSlots(project, true),
				setupCoverageSlots(project, true),
			]);
			await teardown1();
			writeFileSync(${JSON.stringify(afterFirstTeardownPath)}, process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED ?? "");
			while (!existsSync(${JSON.stringify(secondReleasePath)})) {
				await delay(20);
			}
			await teardown2();
			writeFileSync(${JSON.stringify(finalEnvPath)}, String(process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED));
		`;
		const env: NodeJS.ProcessEnv = { ...process.env };
		delete env.WALLPAPERDB_COVERAGE_SLOT_INHERITED;
		env.WALLPAPERDB_COVERAGE_SLOT_DIR = slotDir;
		env.WALLPAPERDB_DOCKER_SLOTS = "1";
		env.WALLPAPERDB_SUITE_SLOTS = "3";
		const multi = spawn(
			process.execPath,
			["--input-type=module", "-e", script],
			{ cwd: wsA, env, stdio: ["ignore", "ignore", "pipe"] },
		);
		let multiStderr = "";
		let multiExited = false;
		multi.stderr?.on("data", (chunk: Buffer | string) => {
			multiStderr += chunk.toString();
		});
		const multiDone = new Promise<{ status: number | null; stderr: string }>(
			(resolve, reject) => {
				multi.once("error", (error) => {
					multiExited = true;
					reject(error);
				});
				multi.once("close", (status) => {
					multiExited = true;
					resolve({ status, stderr: multiStderr });
				});
			},
		);
		t.onTestFinished(async () => {
			if (multiExited) return;
			try {
				multi.kill("SIGTERM");
			} catch {}
			await Promise.race([multiDone.catch(() => {}), delay(500)]);
			if (!multiExited) {
				try {
					multi.kill("SIGKILL");
				} catch {}
				await multiDone.catch(() => {});
			}
		});

		await waitForFile(afterFirstTeardownPath);
		expect(readFileSync(afterFirstTeardownPath, "utf8")).toBe("1");

		const waiter = spawnSlotHolder(t, {
			slotDir,
			cwd: wsB,
			docker: true,
			tagsFilter: ["boundary/integration"],
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "docker-waiter",
		});
		await delay(100);
		expect(existsSync(waiter.readyPath)).toBe(false);

		writeFileSync(secondReleasePath, "go");
		await waitForFile(waiter.readyPath);
		waiter.release();

		const [multiRes, waiterRes] = await Promise.all([multiDone, waiter.done]);
		expect(multiRes.status, multiRes.stderr).toBe(0);
		expect(waiterRes.status, waiterRes.stderr).toBe(0);
		expect(readFileSync(finalEnvPath, "utf8")).toBe("undefined");
	});

	it("closes already-held descriptors and clears inherited state when slot acquisition fails mid-sequence", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-rollback-");
		const slotDir = join(root, "slots");
		const wsA = join(root, "ws-a");
		mkdirSync(slotDir, { recursive: true });
		mkdirSync(wsA, { recursive: true });
		// Pre-create suite-0.lock as a directory so suite acquisition fails after docker and workspace locks succeed.
		mkdirSync(join(slotDir, "suite-0.lock"));

		const script = `
			import { spawnSync } from "node:child_process";
			import { readdirSync } from "node:fs";
			import { join } from "node:path";
			import { setupCoverageSlots } from ${JSON.stringify(coverageSlotsUrl)};
			const project = {
				config: { tagsFilter: ["boundary/integration"] },
				vitest: { config: { tagsFilter: ["boundary/integration"] } },
			};
			let failed = false;
			try {
				await setupCoverageSlots(project, true);
			} catch {
				failed = true;
			}
			if (!failed) process.exit(2);
			if (process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED !== undefined) process.exit(3);
			for (const entry of readdirSync(${JSON.stringify(slotDir)})) {
				if (entry === "suite-0.lock" || !entry.endsWith(".lock")) continue;
				if (spawnSync("flock", ["-n", join(${JSON.stringify(slotDir)}, entry), "true"]).status !== 0) process.exit(4);
			}
		`;
		const env: NodeJS.ProcessEnv = { ...process.env };
		delete env.WALLPAPERDB_COVERAGE_SLOT_INHERITED;
		env.WALLPAPERDB_COVERAGE_SLOT_DIR = slotDir;
		env.WALLPAPERDB_DOCKER_SLOTS = "1";
		env.WALLPAPERDB_SUITE_SLOTS = "1";

		const result = spawnSync(
			process.execPath,
			["--input-type=module", "-e", script],
			{ cwd: wsA, env, encoding: "utf8" },
		);
		expect(result.status, result.stderr).toBe(0);
	});
});
