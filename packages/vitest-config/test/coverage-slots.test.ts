import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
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

function spawnSlotHolder(options: {
	slotDir: string;
	cwd: string;
	docker: boolean;
	tagsFilter?: string[];
	dockerSlots?: number;
	suiteSlots?: number;
	inherited?: boolean;
	markerDir: string;
	name: string;
}): SlotHolder {
	const readyPath = join(options.markerDir, `${options.name}.ready`);
	const releasePath = join(options.markerDir, `${options.name}.release`);
	const script = `
		import { existsSync, writeFileSync } from "node:fs";
		import { setTimeout as delay } from "node:timers/promises";
		import { setupCoverageSlots } from ${JSON.stringify(coverageSlotsUrl)};

		const project = {
			config: { tagsFilter: ${JSON.stringify(options.tagsFilter)} },
			vitest: { config: { tagsFilter: ${JSON.stringify(options.tagsFilter)} } },
		};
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
	if (options.inherited) {
		env.WALLPAPERDB_COVERAGE_SLOT_INHERITED = "1";
	}

	const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
		cwd: options.cwd,
		env,
		stdio: ["ignore", "ignore", "pipe"],
	});

	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer | string) => {
		stderr += chunk.toString();
	});

	const done = new Promise<{ status: number | null; stderr: string }>(
		(resolve, reject) => {
			child.once("error", reject);
			child.once("close", (status) => resolve({ status, stderr }));
		},
	);

	return {
		readyPath,
		release: () => writeFileSync(releasePath, "go"),
		done,
	};
}

describe("coverage slot configuration wiring", detail, () => {
	it("omits slot hooks when WALLPAPERDB_COVERAGE_SLOT_DIR is unset", () => {
		const previous = process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
		delete process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
		try {
			const native = defineNativeConfig({ test: { name: "plain" } });
			expect(native.test?.globalSetup).toBeUndefined();
			expect(native.plugins).toBeUndefined();
		} finally {
			if (previous !== undefined) {
				process.env.WALLPAPERDB_COVERAGE_SLOT_DIR = previous;
			}
		}
	});

	it("prepends docker and suite globalSetup entries and wires workspace plugin for non-docker configs", () => {
		const previous = process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
		process.env.WALLPAPERDB_COVERAGE_SLOT_DIR = "/tmp/slot-config-test";
		try {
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

			const nonDockerNative = defineNativeConfig({ test: { name: "factory" } });
			expect(nonDockerNative.test?.globalSetup).toEqual([suiteSetupPath]);
			expect(
				(nonDockerNative.plugins as Array<{ name?: string }>)[0]?.name,
			).toBe("wallpaperdb-workspace-slot");

			const webConfig = defineWebConfig({ test: { name: "web" } }) as {
				test?: { globalSetup?: string[] };
				plugins?: Array<{ name?: string }>;
			};
			expect(webConfig.test?.globalSetup).toEqual([suiteSetupPath]);
			expect(webConfig.plugins?.[0]?.name).toBe("wallpaperdb-workspace-slot");

			const browserConfig = defineBrowserConfig({
				test: { browser: { enabled: true } },
			}) as {
				test?: { globalSetup?: string[] };
				plugins?: Array<{ name?: string }>;
			};
			expect(browserConfig.test?.globalSetup).toEqual([suiteSetupPath]);
			expect(browserConfig.plugins?.[0]?.name).toBe(
				"wallpaperdb-workspace-slot",
			);
		} finally {
			if (previous === undefined) {
				delete process.env.WALLPAPERDB_COVERAGE_SLOT_DIR;
			} else {
				process.env.WALLPAPERDB_COVERAGE_SLOT_DIR = previous;
			}
		}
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

		const first = spawnSlotHolder({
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

		const second = spawnSlotHolder({
			slotDir,
			cwd: wsB,
			docker: true,
			tagsFilter: ["boundary/integration"],
			dockerSlots: 1,
			suiteSlots: 3,
			markerDir: markers,
			name: "docker-2",
		});

		const unitBypass = spawnSlotHolder({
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

	it("serializes concurrent runs in the same workspace while allowing different workspaces to overlap", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-workspace-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		for (const dir of [slotDir, markers, wsA, wsB]) {
			mkdirSync(dir, { recursive: true });
		}

		const first = spawnSlotHolder({
			slotDir,
			cwd: wsA,
			docker: false,
			suiteSlots: 3,
			markerDir: markers,
			name: "ws-a-1",
		});
		await waitForFile(first.readyPath);

		const sameWs = spawnSlotHolder({
			slotDir,
			cwd: wsA,
			docker: false,
			suiteSlots: 3,
			markerDir: markers,
			name: "ws-a-2",
		});
		const otherWs = spawnSlotHolder({
			slotDir,
			cwd: wsB,
			docker: false,
			suiteSlots: 3,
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

	it("bounds total active suites and allows inherited nested Vitest runs without deadlocking", async (t) => {
		const root = createTempDir(t, "wallpaperdb-slots-suite-");
		const slotDir = join(root, "slots");
		const markers = join(root, "markers");
		const wsA = join(root, "ws-a");
		const wsB = join(root, "ws-b");
		const wsC = join(root, "ws-c");
		for (const dir of [slotDir, markers, wsA, wsB, wsC]) {
			mkdirSync(dir, { recursive: true });
		}

		const first = spawnSlotHolder({
			slotDir,
			cwd: wsA,
			docker: false,
			suiteSlots: 2,
			markerDir: markers,
			name: "suite-1",
		});
		const second = spawnSlotHolder({
			slotDir,
			cwd: wsB,
			docker: false,
			suiteSlots: 2,
			markerDir: markers,
			name: "suite-2",
		});
		await Promise.all([
			waitForFile(first.readyPath),
			waitForFile(second.readyPath),
		]);

		const third = spawnSlotHolder({
			slotDir,
			cwd: wsC,
			docker: false,
			suiteSlots: 2,
			markerDir: markers,
			name: "suite-3",
		});
		const inherited = spawnSlotHolder({
			slotDir,
			cwd: wsA,
			docker: false,
			suiteSlots: 2,
			inherited: true,
			markerDir: markers,
			name: "nested",
		});

		await waitForFile(inherited.readyPath);
		expect(existsSync(third.readyPath)).toBe(false);

		inherited.release();
		first.release();
		await waitForFile(third.readyPath);
		second.release();
		third.release();

		const results = await Promise.all([
			first.done,
			second.done,
			third.done,
			inherited.done,
		]);
		for (const result of results) {
			expect(result.status, result.stderr).toBe(0);
		}
	});
});
