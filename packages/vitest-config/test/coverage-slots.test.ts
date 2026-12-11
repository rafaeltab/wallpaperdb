import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it, type TestContext, vi } from "vitest";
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
const vitestConfigUrl = new URL("../dist/index.js", import.meta.url).href;
const suiteSetupPath = fileURLToPath(
	new URL("../src/coverage-slots-setup.js", import.meta.url),
);
const dockerSetupPath = fileURLToPath(
	new URL("../src/coverage-docker-slots-setup.js", import.meta.url),
);
const exclusiveSetupPath = fileURLToPath(
	new URL("../src/coverage-exclusive-slots-setup.js", import.meta.url),
);
const browserSetupPath = fileURLToPath(
	new URL("../src/coverage-browser-slots-setup.js", import.meta.url),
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

async function waitForAnyFile(
	paths: readonly string[],
	timeoutMs = 5000,
): Promise<string> {
	return vi.waitFor(
		() => {
			const found = paths.find((path) => existsSync(path));
			if (found === undefined) {
				throw new Error(`Timed out waiting for any of ${paths.join(", ")}`);
			}
			return found;
		},
		{ timeout: timeoutMs, interval: 20 },
	);
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
	await waitForAnyFile([path], timeoutMs);
}

function slotEnv(options: {
	slotDir: string;
	dockerSlots?: number;
	suiteSlots?: number;
}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	delete env.WALLPAPERDB_COVERAGE_SLOT_INHERITED;
	delete env.WALLPAPERDB_DOCKER_SLOTS;
	delete env.WALLPAPERDB_SUITE_SLOTS;
	env.WALLPAPERDB_COVERAGE_SLOT_DIR = options.slotDir;
	if (options.dockerSlots !== undefined) {
		env.WALLPAPERDB_DOCKER_SLOTS = String(options.dockerSlots);
	}
	if (options.suiteSlots !== undefined) {
		env.WALLPAPERDB_SUITE_SLOTS = String(options.suiteSlots);
	}
	return env;
}

function spawnNodeModule(
	t: TestContext,
	script: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	extraArgs: string[] = [],
): Promise<{ status: number | null; stderr: string }> {
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			script,
			...(extraArgs.length > 0 ? ["--", ...extraArgs] : []),
		],
		{
			cwd,
			env,
			stdio: ["ignore", "ignore", "pipe"],
		},
	);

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
		// biome-ignore lint/plugin/noTestSetTimeout: SIGTERM-to-SIGKILL escalation grace deadline for a child that ignores termination
		await Promise.race([done.catch(() => {}), delay(500)]);
		if (!exited) {
			try {
				child.kill("SIGKILL");
			} catch {}
			await done.catch(() => {});
		}
	});

	return done;
}

interface SlotHolder {
	startedPath: string;
	preReadyPath: string;
	readyPath: string;
	release(): void;
	done: Promise<{ status: number | null; stderr: string }>;
}

function spawnSlotHolder(
	t: TestContext,
	options: {
		slotDir: string;
		cwd: string;
		dockerMode: "none" | "integration" | "exclusive-integration" | "always";
		tagsFilter?: string[];
		extraArgs?: string[];
		dockerSlots?: number;
		suiteSlots?: number;
		preAcquire?: boolean;
		markerDir: string;
		name: string;
	},
): SlotHolder {
	const startedPath = join(options.markerDir, `${options.name}.started`);
	const preReadyPath = join(options.markerDir, `${options.name}.pre-ready`);
	const readyPath = join(options.markerDir, `${options.name}.ready`);
	const releasePath = join(options.markerDir, `${options.name}.release`);
	const script = `
		import { existsSync, writeFileSync } from "node:fs";
		import { setTimeout as delay } from "node:timers/promises";
		import { acquirePreViteSlots, setupCoverageSlots } from ${JSON.stringify(coverageSlotsUrl)};

		const project = {
			config: { tagsFilter: ${JSON.stringify(options.tagsFilter)} },
			vitest: { config: { tagsFilter: ${JSON.stringify(options.tagsFilter)} } },
		};
		writeFileSync(${JSON.stringify(startedPath)}, String(process.pid));
		if (${JSON.stringify(Boolean(options.preAcquire))}) {
			await acquirePreViteSlots(${JSON.stringify(options.dockerMode)});
			writeFileSync(${JSON.stringify(preReadyPath)}, String(process.pid));
		}
		const teardown = await setupCoverageSlots(project, ${JSON.stringify(options.dockerMode)});
		writeFileSync(${JSON.stringify(readyPath)}, String(process.pid));
		while (!existsSync(${JSON.stringify(releasePath)})) {
			await delay(20);
		}
		if (teardown) await teardown();
	`;

	const done = spawnNodeModule(
		t,
		script,
		options.cwd,
		slotEnv(options),
		options.extraArgs,
	);
	return {
		startedPath,
		preReadyPath,
		readyPath,
		release: () => writeFileSync(releasePath, "go"),
		done,
	};
}

function workspaceLockPath(slotDir: string, cwd: string): string {
	const hash = createHash("sha256")
		.update(resolve(cwd))
		.digest("hex")
		.slice(0, 16);
	return join(slotDir, `workspace-${hash}-0.lock`);
}

function isLocked(lockPath: string): boolean {
	return spawnSync("flock", ["-n", lockPath, "true"]).status !== 0;
}

async function waitForLock(lockPath: string, timeoutMs = 5000): Promise<void> {
	await vi.waitFor(
		() => {
			if (!isLocked(lockPath)) {
				throw new Error(`Timed out waiting for lock ${lockPath}`);
			}
		},
		{ timeout: timeoutMs, interval: 20 },
	);
}

describe("coverage slot configuration wiring", detail, () => {
	it("omits slot hooks when WALLPAPERDB_COVERAGE_SLOT_DIR is unset", () => {
		withSlotDirEnv(undefined, () => {
			const native = defineNativeConfig({ test: { name: "plain" } });
			expect(native.test?.globalSetup).toBeUndefined();
			expect(native.plugins).toBeUndefined();
		});
	});

	it("prepends docker globalSetup on root and projects and wires enforce-pre coverage slot plugin", () => {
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
			const plugin = (
				dockerConfig.plugins as Array<{
					name?: string;
					enforce?: string;
					config?: () => Promise<void>;
				}>
			)[0];
			expect(plugin).toMatchObject({
				name: "wallpaperdb-coverage-slots",
				enforce: "pre",
			});
			expect(typeof plugin.config).toBe("function");
		});
	});

	it("wires exclusive globalSetup and enforce-pre coverage slot plugin for exclusive native configs", () => {
		withSlotDirEnv("/tmp/slot-config-test", () => {
			const exclusiveNative = defineNativeConfig(
				{ test: { name: "factory" } },
				{ exclusive: true },
			);
			expect(exclusiveNative.test?.globalSetup).toEqual([exclusiveSetupPath]);
			const plugin = (
				exclusiveNative.plugins as Array<{
					name?: string;
					enforce?: string;
					config?: () => Promise<void>;
				}>
			)[0];
			expect(plugin).toMatchObject({
				name: "wallpaperdb-coverage-slots",
				enforce: "pre",
			});
			expect(typeof plugin.config).toBe("function");
		});
	});

	it("wires suite globalSetup and enforce-pre coverage slot plugin for non-docker native configs", () => {
		withSlotDirEnv("/tmp/slot-config-test", () => {
			const nonDockerNative = defineNativeConfig({ test: { name: "factory" } });
			expect(nonDockerNative.test?.globalSetup).toEqual([suiteSetupPath]);
			const plugin = (
				nonDockerNative.plugins as Array<{
					name?: string;
					enforce?: string;
					config?: () => Promise<void>;
				}>
			)[0];
			expect(plugin).toMatchObject({
				name: "wallpaperdb-coverage-slots",
				enforce: "pre",
			});
			expect(typeof plugin.config).toBe("function");
		});
	});

	it("wires suite globalSetup and enforce-pre coverage slot plugin for web configs", () => {
		withSlotDirEnv("/tmp/slot-config-test", () => {
			const webConfig = defineWebConfig({ test: { name: "web" } }) as {
				test?: { globalSetup?: string[] };
				plugins?: Array<{ name?: string; enforce?: string }>;
			};
			expect(webConfig.test?.globalSetup).toEqual([suiteSetupPath]);
			expect(webConfig.plugins?.[0]).toMatchObject({
				name: "wallpaperdb-coverage-slots",
				enforce: "pre",
			});
		});
	});

	it("wires browser globalSetup and enforce-pre coverage slot plugin for browser configs", () => {
		withSlotDirEnv("/tmp/slot-config-test", () => {
			const browserConfig = defineBrowserConfig({
				test: { browser: { enabled: true } },
			}) as {
				test?: { globalSetup?: string[] };
				plugins?: Array<{ name?: string; enforce?: string }>;
			};
			expect(browserConfig.test?.globalSetup).toEqual([browserSetupPath]);
			expect(browserConfig.plugins?.[0]).toMatchObject({
				name: "wallpaperdb-coverage-slots",
				enforce: "pre",
			});
		});
	});
});

describe("coverage slot flock coordination", detail, () => {
	it("serializes docker integration and browser runs while allowing docker-mode unit runs to bypass the docker slot", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-docker-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		const wsC = join(root, "ws-c");
		const wsD = join(root, "ws-d");
		for (const dir of [slotDir, markers, wsA, wsB, wsC, wsD]) {
			mkdirSync(dir, { recursive: true });
		}

		const first = spawnSlotHolder(t, {
			slotDir,
			cwd: wsA,
			dockerMode: "integration",
			tagsFilter: ["boundary/integration"],
			extraArgs: ["--tags-filter=boundary/integration"],
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "docker-1",
		});
		await waitForFile(first.readyPath);

		const second = spawnSlotHolder(t, {
			slotDir,
			cwd: wsB,
			dockerMode: "integration",
			tagsFilter: ["boundary/integration"],
			extraArgs: ["--tags-filter", "boundary/integration"],
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "docker-2",
		});

		const browserUnit = spawnSlotHolder(t, {
			slotDir,
			cwd: wsD,
			dockerMode: "always",
			tagsFilter: ["boundary/unit"],
			extraArgs: ["--tags-filter=boundary/unit"],
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "browser-unit",
		});

		const unitBypass = spawnSlotHolder(t, {
			slotDir,
			cwd: wsC,
			dockerMode: "integration",
			tagsFilter: ["boundary/unit"],
			extraArgs: ["--tags-filter=boundary/unit"],
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "unit-bypass",
		});

		await waitForFile(unitBypass.readyPath);
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(true);
		expect(existsSync(second.preReadyPath)).toBe(false);
		expect(existsSync(browserUnit.preReadyPath)).toBe(false);

		first.release();
		const winner = await waitForAnyFile([
			second.readyPath,
			browserUnit.readyPath,
		]);
		// Only one of second or browserUnit may hold the docker slot at a time.
		if (winner === second.readyPath) {
			expect(existsSync(browserUnit.preReadyPath)).toBe(false);
			second.release();
			await waitForFile(browserUnit.readyPath);
			browserUnit.release();
		} else {
			expect(existsSync(second.preReadyPath)).toBe(false);
			browserUnit.release();
			await waitForFile(second.readyPath);
			second.release();
		}
		unitBypass.release();

		const results = await Promise.all([
			first.done,
			second.done,
			browserUnit.done,
			unitBypass.done,
		]);
		for (const result of results) {
			expect(result.status, result.stderr).toBe(0);
		}
	});

	it("executes pre-Vite plugin config hooks with dockerMode forwarded from defineNativeConfig and defineBrowserConfig", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-plugin-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		const wsC = join(root, "ws-c");
		for (const dir of [slotDir, markers, wsA, wsB, wsC]) {
			mkdirSync(dir, { recursive: true });
		}

		const spawnPluginRunner = (options: {
			cwd: string;
			builderExpr: string;
			extraArgs: string[];
			name: string;
		}) => {
			const readyPath = join(markers, `${options.name}.ready`);
			const releasePath = join(markers, `${options.name}.release`);
			const script = `
				import { existsSync, writeFileSync } from "node:fs";
				import { setTimeout as delay } from "node:timers/promises";
				import { defineBrowserConfig, defineNativeConfig } from ${JSON.stringify(vitestConfigUrl)};

				const cfg = ${options.builderExpr};
				await cfg.plugins[0].config();
				writeFileSync(${JSON.stringify(readyPath)}, String(process.pid));
				while (!existsSync(${JSON.stringify(releasePath)})) {
					await delay(20);
				}
			`;
			const done = spawnNodeModule(
				t,
				script,
				options.cwd,
				slotEnv({ slotDir, dockerSlots: 1, suiteSlots: 3 }),
				options.extraArgs,
			);
			return {
				readyPath,
				release: () => writeFileSync(releasePath, "go"),
				done,
			};
		};

		const dockerIntegration = spawnPluginRunner({
			cwd: wsA,
			builderExpr: `defineNativeConfig({ test: { name: "docker-int" } }, { docker: true })`,
			extraArgs: ["--tags-filter=boundary/integration"],
			name: "docker-int",
		});
		await waitForFile(dockerIntegration.readyPath);
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(true);

		const browserUnit = spawnPluginRunner({
			cwd: wsB,
			builderExpr: `defineBrowserConfig({ test: { browser: { enabled: true } } })`,
			extraArgs: ["--tags-filter=boundary/unit"],
			name: "browser-unit",
		});
		const dockerUnit = spawnPluginRunner({
			cwd: wsC,
			builderExpr: `defineNativeConfig({ test: { name: "docker-unit" } }, { docker: true })`,
			extraArgs: ["--tags-filter=boundary/unit"],
			name: "docker-unit",
		});

		await waitForFile(dockerUnit.readyPath);
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(true);
		expect(existsSync(browserUnit.readyPath)).toBe(false);

		dockerIntegration.release();
		await waitForFile(browserUnit.readyPath);
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(true);

		dockerUnit.release();
		browserUnit.release();

		const results = await Promise.all([
			dockerIntegration.done,
			browserUnit.done,
			dockerUnit.done,
		]);
		for (const result of results) {
			expect(result.status, result.stderr).toBe(0);
		}
	});

	it("acquires slots in acquirePreViteSlots before setupCoverageSlots and releases them on teardown", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-pre-vite-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		for (const dir of [slotDir, markers, wsA, wsB]) {
			mkdirSync(dir, { recursive: true });
		}

		const firstPreReady = join(markers, "first.pre-ready");
		const firstProceedToSetup = join(markers, "first.proceed");
		const firstReady = join(markers, "first.ready");
		const firstRelease = join(markers, "first.release");
		const firstDone = spawnNodeModule(
			t,
			`
				import { existsSync, writeFileSync } from "node:fs";
				import { setTimeout as delay } from "node:timers/promises";
				import { acquirePreViteSlots, setupCoverageSlots } from ${JSON.stringify(coverageSlotsUrl)};

				await acquirePreViteSlots("none");
				writeFileSync(${JSON.stringify(firstPreReady)}, "acquired");
				while (!existsSync(${JSON.stringify(firstProceedToSetup)})) {
					await delay(20);
				}
				const teardown = await setupCoverageSlots({ config: {}, vitest: { config: {} } }, "none");
				writeFileSync(${JSON.stringify(firstReady)}, "setup");
				while (!existsSync(${JSON.stringify(firstRelease)})) {
					await delay(20);
				}
				if (teardown) await teardown();
			`,
			wsA,
			slotEnv({ slotDir, suiteSlots: 1 }),
		);

		await waitForFile(firstPreReady);
		// Verify both workspace and suite locks are already held before setupCoverageSlots runs.
		expect(isLocked(join(slotDir, "suite-0.lock"))).toBe(true);

		const sameWsWaiter = spawnSlotHolder(t, {
			slotDir,
			cwd: wsA,
			dockerMode: "none",
			suiteSlots: 1,
			preAcquire: true,
			markerDir: markers,
			name: "same-ws-waiter",
		});
		const otherWsSuiteWaiter = spawnSlotHolder(t, {
			slotDir,
			cwd: wsB,
			dockerMode: "none",
			suiteSlots: 1,
			preAcquire: true,
			markerDir: markers,
			name: "other-ws-suite-waiter",
		});

		writeFileSync(firstProceedToSetup, "go");
		await waitForFile(firstReady);
		expect(existsSync(sameWsWaiter.preReadyPath)).toBe(false);
		expect(existsSync(otherWsSuiteWaiter.preReadyPath)).toBe(false);

		writeFileSync(firstRelease, "go");
		const firstResult = await firstDone;
		expect(firstResult.status, firstResult.stderr).toBe(0);

		sameWsWaiter.release();
		otherWsSuiteWaiter.release();
		const [sameRes, otherRes] = await Promise.all([
			sameWsWaiter.done,
			otherWsSuiteWaiter.done,
		]);
		expect(sameRes.status, sameRes.stderr).toBe(0);
		expect(otherRes.status, otherRes.stderr).toBe(0);
		expect(isLocked(join(slotDir, "suite-0.lock"))).toBe(false);
	});

	it("serializes concurrent runs in the same workspace while allowing different workspaces to overlap", async (t) => {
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
			dockerMode: "none",
			suiteSlots: 3,
			preAcquire: true,
			markerDir: markers,
			name: "ws-a-1",
		});
		await waitForFile(first.readyPath);

		const sameWs = spawnSlotHolder(t, {
			slotDir,
			cwd: wsA,
			dockerMode: "none",
			suiteSlots: 3,
			preAcquire: true,
			markerDir: markers,
			name: "ws-a-2",
		});
		const otherWs = spawnSlotHolder(t, {
			slotDir,
			cwd: wsB,
			dockerMode: "none",
			suiteSlots: 3,
			preAcquire: true,
			markerDir: markers,
			name: "ws-b-1",
		});

		await waitForFile(otherWs.readyPath);
		expect(existsSync(sameWs.preReadyPath)).toBe(false);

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
			dockerMode: "none",
			markerDir: markers,
			name: "suite-1",
		});
		await waitForFile(first.readyPath);

		const parentReadyPath = join(markers, "parent.ready");
		const runNestedPath = join(markers, "parent.run-nested");
		const nestedDonePath = join(markers, "nested.done");
		const parentTeardownPath = join(markers, "parent.teardown");
		const parentScript = `
			import { spawnSync } from "node:child_process";
			import { existsSync, writeFileSync } from "node:fs";
			import { setTimeout as delay } from "node:timers/promises";
			import { setupCoverageSlots } from ${JSON.stringify(coverageSlotsUrl)};

			const project = { config: {}, vitest: { config: {} } };
			const teardown = await setupCoverageSlots(project, "none");
			writeFileSync(${JSON.stringify(parentReadyPath)}, process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED ?? "");
			while (!existsSync(${JSON.stringify(runNestedPath)})) {
				await delay(20);
			}
			const nestedScript = \`
				import { writeFileSync } from "node:fs";
				import { acquirePreViteSlots, setupCoverageSlots } from \${JSON.stringify(${JSON.stringify(coverageSlotsUrl)})};
				await acquirePreViteSlots("always");
				const nestedTeardown = await setupCoverageSlots({ config: {}, vitest: { config: {} } }, "integration");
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
			while (!existsSync(${JSON.stringify(parentTeardownPath)})) {
				await delay(20);
			}
			if (teardown) await teardown();
		`;
		const parentDone = spawnNodeModule(
			t,
			parentScript,
			wsB,
			slotEnv({ slotDir }),
		);

		await waitForFile(parentReadyPath);
		expect(readFileSync(parentReadyPath, "utf8")).toBe("1");

		const third = spawnSlotHolder(t, {
			slotDir,
			cwd: wsC,
			dockerMode: "none",
			markerDir: markers,
			name: "suite-3",
		});

		writeFileSync(runNestedPath, "go");
		await waitForFile(nestedDonePath);
		expect(readFileSync(nestedDonePath, "utf8")).toBe("ok");
		// Both suite slots are still held by first and parentChild; third must remain blocked.
		expect(isLocked(join(slotDir, "suite-0.lock"))).toBe(true);
		expect(isLocked(join(slotDir, "suite-1.lock"))).toBe(true);
		expect(existsSync(third.readyPath)).toBe(false);

		writeFileSync(parentTeardownPath, "go");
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
		const wsC = join(root, "ws-c");
		for (const dir of [slotDir, markers, wsA, wsB, wsC]) {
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
				setupCoverageSlots(project, "integration"),
				setupCoverageSlots(project, "integration"),
			]);
			await teardown1();
			writeFileSync(${JSON.stringify(afterFirstTeardownPath)}, process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED ?? "");
			while (!existsSync(${JSON.stringify(secondReleasePath)})) {
				await delay(20);
			}
			await teardown2();
			writeFileSync(${JSON.stringify(finalEnvPath)}, String(process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED));
		`;
		const multiDone = spawnNodeModule(
			t,
			script,
			wsA,
			slotEnv({ slotDir, dockerSlots: 1, suiteSlots: 3 }),
		);

		await waitForFile(afterFirstTeardownPath);
		expect(readFileSync(afterFirstTeardownPath, "utf8")).toBe("1");
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(true);

		const waiter = spawnSlotHolder(t, {
			slotDir,
			cwd: wsB,
			dockerMode: "integration",
			tagsFilter: ["boundary/integration"],
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "docker-waiter",
		});
		const nonBlockedPeer = spawnSlotHolder(t, {
			slotDir,
			cwd: wsC,
			dockerMode: "none",
			suiteSlots: 3,
			markerDir: markers,
			name: "peer",
		});
		await waitForFile(nonBlockedPeer.readyPath);
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(true);
		expect(existsSync(waiter.readyPath)).toBe(false);

		writeFileSync(secondReleasePath, "go");
		await waitForFile(waiter.readyPath);
		nonBlockedPeer.release();
		waiter.release();

		const [multiRes, waiterRes, peerRes] = await Promise.all([
			multiDone,
			waiter.done,
			nonBlockedPeer.done,
		]);
		expect(multiRes.status, multiRes.stderr).toBe(0);
		expect(waiterRes.status, waiterRes.stderr).toBe(0);
		expect(peerRes.status, peerRes.stderr).toBe(0);
		expect(readFileSync(finalEnvPath, "utf8")).toBe("undefined");
	});

	it("drains active suites and holds all suite slots for exclusive integration runs while letting unit runs bypass exclusivity", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-exclusive-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		const wsC = join(root, "ws-c");
		const wsD = join(root, "ws-d");
		const wsE = join(root, "ws-e");
		for (const dir of [slotDir, markers, wsA, wsB, wsC, wsD, wsE]) {
			mkdirSync(dir, { recursive: true });
		}

		// Unit-only run on an exclusive config must not acquire docker or all suite slots.
		const exclusiveUnit = spawnSlotHolder(t, {
			slotDir,
			cwd: wsA,
			dockerMode: "exclusive-integration",
			tagsFilter: ["boundary/unit"],
			extraArgs: ["--tags-filter=boundary/unit"],
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 2,
			markerDir: markers,
			name: "exclusive-unit",
		});
		await waitForFile(exclusiveUnit.readyPath);
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(false);

		const activePeer = spawnSlotHolder(t, {
			slotDir,
			cwd: wsB,
			dockerMode: "none",
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 2,
			markerDir: markers,
			name: "active-peer",
		});
		await waitForFile(activePeer.readyPath);

		exclusiveUnit.release();
		const unitResult = await exclusiveUnit.done;
		expect(unitResult.status, unitResult.stderr).toBe(0);

		// Exclusive integration run must wait until activePeer finishes, then hold docker-0 and all suite slots.
		const exclusiveIntegration = spawnSlotHolder(t, {
			slotDir,
			cwd: wsC,
			dockerMode: "exclusive-integration",
			tagsFilter: ["boundary/integration"],
			extraArgs: ["--tags-filter=boundary/integration"],
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 2,
			markerDir: markers,
			name: "exclusive-int",
		});

		await waitForLock(join(slotDir, "docker-0.lock"));
		expect(existsSync(exclusiveIntegration.preReadyPath)).toBe(false);

		activePeer.release();
		await waitForFile(exclusiveIntegration.readyPath);
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(true);
		expect(isLocked(join(slotDir, "suite-0.lock"))).toBe(true);
		expect(isLocked(join(slotDir, "suite-1.lock"))).toBe(true);

		const blockedPeer = spawnSlotHolder(t, {
			slotDir,
			cwd: wsD,
			dockerMode: "none",
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 2,
			markerDir: markers,
			name: "blocked-peer",
		});
		const blockedDocker = spawnSlotHolder(t, {
			slotDir,
			cwd: wsE,
			dockerMode: "integration",
			tagsFilter: ["boundary/integration"],
			extraArgs: ["--tags-filter=boundary/integration"],
			preAcquire: true,
			dockerSlots: 1,
			suiteSlots: 2,
			markerDir: markers,
			name: "blocked-docker",
		});

		await waitForLock(workspaceLockPath(slotDir, wsD));
		await waitForFile(blockedDocker.startedPath);
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(true);
		expect(isLocked(join(slotDir, "suite-0.lock"))).toBe(true);
		expect(isLocked(join(slotDir, "suite-1.lock"))).toBe(true);
		expect(existsSync(blockedPeer.preReadyPath)).toBe(false);
		expect(existsSync(blockedDocker.preReadyPath)).toBe(false);

		exclusiveIntegration.release();
		await waitForFile(blockedPeer.readyPath);
		await waitForFile(blockedDocker.readyPath);
		blockedPeer.release();
		blockedDocker.release();

		const results = await Promise.all([
			activePeer.done,
			exclusiveIntegration.done,
			blockedPeer.done,
			blockedDocker.done,
		]);
		for (const result of results) {
			expect(result.status, result.stderr).toBe(0);
		}
		expect(isLocked(join(slotDir, "docker-0.lock"))).toBe(false);
		expect(isLocked(join(slotDir, "suite-0.lock"))).toBe(false);
		expect(isLocked(join(slotDir, "suite-1.lock"))).toBe(false);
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
				await setupCoverageSlots(project, "integration");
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
		const result = spawnSync(
			process.execPath,
			["--input-type=module", "-e", script],
			{
				cwd: wsA,
				env: slotEnv({ slotDir, dockerSlots: 1, suiteSlots: 1 }),
				encoding: "utf8",
			},
		);
		expect(result.status, result.stderr).toBe(0);
	});

	it("releases docker, workspace, and earlier suite slots when exclusive acquisition fails mid-sequence", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-exclusive-rollback-");
		const slotDir = join(root, "slots");
		const wsA = join(root, "ws-a");
		mkdirSync(slotDir, { recursive: true });
		mkdirSync(wsA, { recursive: true });
		// Pre-create suite-1.lock as a directory so exclusive acquisition acquires docker, workspace, and suite-0 before failing.
		mkdirSync(join(slotDir, "suite-1.lock"));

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
				await setupCoverageSlots(project, "exclusive-integration");
			} catch {
				failed = true;
			}
			if (!failed) process.exit(2);
			if (process.env.WALLPAPERDB_COVERAGE_SLOT_INHERITED !== undefined) process.exit(3);
			for (const entry of readdirSync(${JSON.stringify(slotDir)})) {
				if (entry === "suite-1.lock" || !entry.endsWith(".lock")) continue;
				if (spawnSync("flock", ["-n", join(${JSON.stringify(slotDir)}, entry), "true"]).status !== 0) process.exit(4);
			}
		`;
		const result = spawnSync(
			process.execPath,
			["--input-type=module", "-e", script],
			{
				cwd: wsA,
				env: slotEnv({ slotDir, dockerSlots: 1, suiteSlots: 2 }),
				encoding: "utf8",
			},
		);
		expect(result.status, result.stderr).toBe(0);
	});
});
