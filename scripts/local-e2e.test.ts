import assert from "node:assert/strict";
import {
	spawn,
	spawnSync,
	type ChildProcess,
	type SpawnSyncReturns,
} from "node:child_process";
import { createServer } from "node:http";
import {
	copyFileSync,
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	symlinkSync,
	linkSync,
	readSync,
	readFileSync,
	readdirSync,
	statSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { expect, test, type TestContext } from "vitest";
import { serviceCompositionTests } from "./test-tags.ts";

function diagnosticsDirectory(output: string) {
	const match = output.match(/E2E diagnostics retained at (\S+)\./);
	assert.ok(match, "Expected a diagnostics directory in the command output");
	return match[1];
}

function signalFixtureGroup(child: ChildProcess, signal: NodeJS.Signals) {
	assert.ok(child.pid, "Expected the fixture process to have started");
	process.kill(-child.pid, signal);
}

const repository = new URL("../", import.meta.url).pathname;

test(
	"Make passes browser credentials only to the browser E2E package",
	serviceCompositionTests,
	(t) => {
		const f = fixture(t);
		const manifest = JSON.parse(
			readFileSync(join(repository, "package.json"), "utf8"),
		);
		writeFileSync(
			join(f.root, "package.json"),
			JSON.stringify({
				name: "e2e-environment-fixture",
				private: true,
				packageManager: manifest.packageManager,
			}),
		);
		for (const name of [
			"turbo.json",
			"pnpm-workspace.yaml",
			"pnpm-lock.yaml",
		] as const)
			copyFileSync(join(repository, name), join(f.root, name));
		const browserConfig = "apps/web-e2e/turbo.json";
		if (existsSync(join(repository, browserConfig)))
			copyFileSync(
				join(repository, browserConfig),
				join(f.root, browserConfig),
			);
		writeFileSync(
			join(f.root, "probe.mjs"),
			`import { appendFileSync } from 'node:fs';
appendFileSync(new URL('./environment.jsonl', import.meta.url), JSON.stringify({
  package: process.env.npm_package_name,
  credentials: Object.fromEntries(['CLERK_SECRET_KEY', 'E2E_BASE_TEST_EMAIL', 'E2E_BASE_TEST_PASSWORD'].map(key => [key, process.env[key] ?? null]))
}) + '\\n');`,
		);
		for (const name of ["web-e2e", "test-utils", "testcontainers"] as const) {
			const directory = join(
				f.root,
				name === "web-e2e" ? "apps" : "packages",
				name,
			);
			writeFileSync(
				join(directory, "package.json"),
				JSON.stringify({
					name: `@wallpaperdb/${name}`,
					scripts: { "test:e2e": "node ../../probe.mjs" },
				}),
			);
		}
		const credentials = {
			CLERK_SECRET_KEY: "sk_test_fixture_secret",
			E2E_BASE_TEST_EMAIL: "fixture@example.test",
			E2E_BASE_TEST_PASSWORD: "fixture-password",
		};
		const result = spawnSync(
			"make",
			[
				"--no-print-directory",
				"SHELL=/bin/sh",
				"test-e2e",
				"GITHUB_ACTIONS=true",
				`TURBO=${join(repository, "node_modules/.bin/turbo")}`,
			],
			{
				cwd: f.root,
				env: { ...f.env, ...credentials },
				encoding: "utf8",
				timeout: 15_000,
			},
		);
		expect(result.status, result.stdout + result.stderr).toBe(0);
		const observed = readFileSync(join(f.root, "environment.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(observed.length).toBe(3);
		for (const entry of observed)
			expect(entry.credentials).toStrictEqual(
				entry.package === "@wallpaperdb/web-e2e"
					? credentials
					: Object.fromEntries(
							Object.keys(credentials).map((key) => [key, null]),
						),
			);
	},
);

interface Fixture {
	root: string;
	env: NodeJS.ProcessEnv & { E2E_LOCK_FILE: string };
	args: string[];
	run: (
		...extra: string[]
	) => import("node:child_process").SpawnSyncReturns<string>;
	calls: () => string[][];
	onOutput?: (
		output: string,
		child: import("node:child_process").ChildProcessWithoutNullStreams,
	) => void;
}
function fixture(t: TestContext): Fixture {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-local-e2e-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, "scripts"));
	mkdirSync(join(root, "scripts/lib"));
	for (const file of ["docker-queue.ts", "errors.ts"] as const) {
		copyFileSync(
			join(repository, "scripts/lib", file),
			join(root, "scripts/lib", file),
		);
	}
	copyFileSync(join(repository, "Makefile"), join(root, "Makefile"));
	for (const file of ["local-e2e.sh", "local-e2e.ts"] as const) {
		try {
			copyFileSync(
				join(repository, "scripts", file),
				join(root, "scripts", file),
			);
		} catch {
			/* Red before implementation. */
		}
	}
	for (const name of [
		"test-utils",
		"testcontainers",
		"web-e2e",
		"asset",
	] as const) {
		const directory = join(
			root,
			name === "web-e2e" || name === "asset" ? "apps" : "packages",
			name,
		);
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			join(directory, "package.json"),
			JSON.stringify({ name: `@wallpaperdb/${name}`, type: "module" }),
		);
	}
	const source = join(root, "apps/web-e2e/src");
	mkdirSync(source, { recursive: true });
	copyFileSync(
		join(repository, "apps/web-e2e/src/environment-contract.ts"),
		join(source, "environment-contract.ts"),
	);
	writeFileSync(
		join(root, "turbo"),
		`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.TEST_OBSERVE_CHILD_ENV) fs.appendFileSync('child-env.jsonl', JSON.stringify({kind: process.argv[1].endsWith('/docker') ? 'docker' : 'turbo', args, values: Object.fromEntries(['CLERK_SECRET_KEY', 'E2E_BASE_TEST_EMAIL', 'E2E_BASE_TEST_PASSWORD', 'E2E_ARTIFACTS_DIR'].map(key => [key, process.env[key] ?? null]))}) + String.fromCharCode(10));
fs.appendFileSync('calls.jsonl', JSON.stringify(['turbo', ...args]) + '\\n');
if (args.includes('--dry=json')) {
  const selected = args.filter(x => x.startsWith('--filter=@')).map(x => x.slice(9));
  console.log(JSON.stringify({ tasks: (selected.length ? selected : ['@wallpaperdb/web-e2e', '@wallpaperdb/test-utils', '@wallpaperdb/testcontainers']).map(name => ({package: name, task: 'test:e2e', command: 'test'})) }));
} else if (args.includes('--filter=@wallpaperdb/web-e2e')) {
  if (process.env.TEST_BEFORE_PLAYWRIGHT_EXIT) process.exit(Number(process.env.TEST_BEFORE_PLAYWRIGHT_EXIT));
  if (process.env.TEST_PACKAGE_CWD) process.chdir('apps/web-e2e');
  const artifacts = process.env.E2E_ARTIFACTS_DIR || 'apps/web-e2e';
  fs.mkdirSync(artifacts + '/test-results', {recursive: true});
  fs.writeFileSync(artifacts + '/test-results/trace.zip', 'retained browser artifact');
  if (process.env.TEST_STUBBORN_DESCENDANT) {
    process.on('SIGTERM', () => process.exit(0));
    const watcher = fs.watch('.', () => {
      if (fs.existsSync('stubborn-descendant.pid')) {
        watcher.close();
        console.log('Browser fixture running');
      }
    });
    require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync('stubborn-descendant.pid', String(process.pid)); setInterval(() => {}, 1000)"], {stdio: ['ignore', 'ignore', 'ignore', ...Array(6).fill('ignore'), 9]});
    setInterval(() => {}, 1000);
  }
  else if (process.env.TEST_HOLD) {
    fs.writeFileSync('active-fixture-child.pid!', String(process.pid));
    const hold = setInterval(() => {}, 1000);
    if (process.env.TEST_PIPE_STREAM) {
      const watcher = fs.watch('.', () => {
        if (!fs.existsSync('pipe-consumer-closed')) return;
        watcher.close();
        process[process.env.TEST_PIPE_STREAM].write('pipe fixture '.repeat(4000) + '\\n');
        if (!process.env.TEST_PIPE_KEEP_OPEN) clearInterval(hold);
      });
    }
    console.log('Browser fixture running');
  }
  else if (process.env.TEST_BROWSER_EXIT) { console.error('private-password sk_test_private'); process.exit(Number(process.env.TEST_BROWSER_EXIT)); }
}
if (!args.includes('--dry=json') && args.includes('--filter=!@wallpaperdb/web-e2e') && process.env.TEST_CONTAINER_EXIT) process.exit(Number(process.env.TEST_CONTAINER_EXIT));
if (!args.includes('--dry=json') && args.includes('--filter=' + process.env.TEST_FAILED_PACKAGE)) process.exit(27);
if (!args.includes('--dry=json') && process.env.TEST_CHILD_SIGNAL) process.kill(process.pid, process.env.TEST_CHILD_SIGNAL);
if (!args.includes('--dry=json') && process.env.TEST_VERBOSE_OUTPUT) {
  (async () => {
    const ending = process.env.TEST_VERBOSE_OUTPUT === 'unterminated' ? '' : process.env.TEST_VERBOSE_OUTPUT === 'progress' ? '\\r' : '\\n';
    const chunk = 'v '.repeat(32767) + 'v' + ending;
    for (let index = 0; index < 1024; index++) {
      const destination = index % 2 ? process.stderr : process.stdout;
      if (!destination.write(chunk)) await new Promise(resolve => destination.once('drain', resolve));
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(root, "docker"),
		`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.TEST_PROFILES_FILE && args.includes('compose')) fs.appendFileSync(process.env.TEST_PROFILES_FILE, JSON.stringify({args, profiles: process.env.COMPOSE_PROFILES}) + '\\n');
if (process.env.TEST_OBSERVE_CHILD_ENV) fs.appendFileSync('child-env.jsonl', JSON.stringify({kind: process.argv[1].endsWith('/docker') ? 'docker' : 'turbo', args, values: Object.fromEntries(['CLERK_SECRET_KEY', 'E2E_BASE_TEST_EMAIL', 'E2E_BASE_TEST_PASSWORD', 'E2E_ARTIFACTS_DIR'].map(key => [key, process.env[key] ?? null]))}) + String.fromCharCode(10));
fs.appendFileSync('calls.jsonl', JSON.stringify(['docker', ...args]) + '\\n');
if (args.includes('info') && process.env.TEST_INFO_EXIT) process.exit(Number(process.env.TEST_INFO_EXIT));
const largeCapture = (args.includes('logs') && process.env.TEST_LARGE_CAPTURE === 'logs') || (args.includes('config') && process.env.TEST_LARGE_CAPTURE === 'config');
if (largeCapture) {
  fs.writeFileSync('capture-fixture-' + (args.includes('infra/docker-compose.apps.yml') ? 'apps' : 'infra') + '.pid', String(process.pid));
  (async () => {
    const chunk = 'capture fixture '.repeat(4096);
    const combined = process.env.TEST_CAPTURE_STREAM === 'both';
    for (let index = 0; index < (combined ? 24 : 1024); index++) {
      const destination = combined ? (index % 2 ? process.stderr : process.stdout) : process.env.TEST_CAPTURE_STREAM === 'stderr' ? process.stderr : process.stdout;
      if (!destination.write(chunk)) await new Promise(resolve => destination.once('drain', resolve));
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
if (args.includes('config') && !largeCapture) console.log(fs.readFileSync('compose.json', 'utf8'));
if (args.includes('logs')) console.log(process.env.TEST_LOG_MESSAGE || 'private-password sk_test_private');
if (args.includes('ps') && args.some(x => x.startsWith('label=')) && process.env.TEST_EXISTING) console.log('existing-resource');
if (args.includes('build') && process.env.TEST_BUILD_EXIT) process.exit(Number(process.env.TEST_BUILD_EXIT));
if (args.includes('run') && process.env.TEST_MOUNT_EXIT) process.exit(Number(process.env.TEST_MOUNT_EXIT));
if (args.includes('up') && process.env.TEST_UP_EXIT) process.exit(Number(process.env.TEST_UP_EXIT));
if (args.includes('up') && args.includes('infra/docker-compose.yml') && args.includes('--wait') && process.env.TEST_FAST_ONE_SHOT && !args.includes('postgres')) {
  console.error('One-shot nats-setup exited successfully before the running/healthy poll'); process.exit(24);
}
if (args.includes('run') && args.includes('nats-setup')) {
  if (process.env.TEST_NATS_SETUP_EXIT) process.exit(Number(process.env.TEST_NATS_SETUP_EXIT));
  fs.writeFileSync('nats-setup-complete', 'complete');
}
if (args.includes('up') && args.includes('infra/docker-compose.apps.yml') && process.env.TEST_FAST_ONE_SHOT && !fs.existsSync('nats-setup-complete')) {
  console.error('Required NATS stream setup did not complete'); process.exit(24);
}
if (args.includes('up') && args.includes('infra/docker-compose.yml') && process.env.TEST_COLD_INFRA && args.includes('--wait')) {
  if (process.env.TEST_INFRA_UNHEALTHY) { console.error('Required infrastructure did not become healthy'); process.exit(24); }
  fs.writeFileSync('infra-health-ready', 'healthy');
}
if (args.includes('up') && args.includes('infra/docker-compose.apps.yml') && process.env.TEST_COLD_INFRA && !fs.existsSync('infra-health-ready')) {
  console.error('Application cannot inspect its not-yet-listening infrastructure'); process.exit(24);
}
if (args.includes('up') && args.includes('infra/docker-compose.apps.yml') && process.env.TEST_BROWSER_FIXTURE) {
  const start = () => {
    console.log('Application fixture starting');
    const watcher = fs.watch('.', () => { if (fs.existsSync('fixture-server-ready')) { watcher.close(); clearTimeout(timer); } });
    const timer = setTimeout(() => { console.error('Fixture server did not start'); process.exit(1); }, 5000);
    if (fs.existsSync('fixture-server-ready')) { watcher.close(); clearTimeout(timer); }
  };
  if (process.env.TEST_UP_DELAY) setTimeout(start, Number(process.env.TEST_UP_DELAY));
  else start();
}
if (args.includes('down') && args.includes('infra/docker-compose.apps.yml') && process.env.TEST_CLEANUP_EXIT && !process.env.TEST_HOLD_CLEANUP) process.exit(Number(process.env.TEST_CLEANUP_EXIT));
if (args.includes('down') && args.includes('infra/docker-compose.apps.yml') && process.env.TEST_HOLD_CLEANUP) { console.log('Cleanup fixture running'); setTimeout(() => process.exit(Number(process.env.TEST_CLEANUP_EXIT || 0)), 100); }
`,
		{ mode: 0o700 },
	);
	const env: Fixture["env"] = {
		...process.env,
		PATH: `${root}:${process.env.PATH}`,
		MAKEFLAGS: "",
		MFLAGS: "",
		MAKELEVEL: "0",
		GITHUB_ACTIONS: "",
		E2E_LOCK_FILE: join(root, "host.lock"),
		TMPDIR: root,
	};
	for (const key of [
		"PACKAGE",
		"ARGS",
		"FORCE",
		"TURBO_FLAGS",
		"COMPOSE_PROJECT_NAME",
		"DOCKER_VALIDATION_LOCK_FILE",
		"DOCKER_VALIDATION_TIMEOUT",
	] as const)
		delete env[key];
	const args = [
		"--no-print-directory",
		"SHELL=/bin/sh",
		"test-e2e",
		`TURBO=${join(root, "turbo")}`,
	];
	return {
		root,
		env,
		args,
		run: (...extra: string[]) =>
			spawnSync("make", [...args, ...extra], {
				cwd: root,
				env,
				encoding: "utf8",
				timeout: 15_000,
			}),
		calls: () =>
			readFileSync(join(root, "calls.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
	};
}

for (const packageName of ["test-utils", "testcontainers"] as const) {
	test(
		`Docker preflight failure preserves the ${packageName} focused rerun`,
		serviceCompositionTests,
		(t) => {
			const f = fixture(t);
			f.env.TEST_INFO_EXIT = "39";
			const result = f.run(
				`PACKAGE=${packageName}`,
				"ARGS=selected.test.ts",
				"FORCE=1",
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/phase "Docker preflight" failed, exit 39/);
			expect(result.stderr).toMatch(
				new RegExp(
					`Focused rerun: make test-e2e PACKAGE=${packageName}.*selected.test.ts.*FORCE=1`,
				),
			);
			expect(
				!f
					.calls()
					.some((call) => call.includes("build") || call.includes("up")),
			).toBeTruthy();
		},
	);
}

for (const [signal, status] of [
	["SIGHUP", 129],
	["SIGINT", 130],
	["SIGTERM", 143],
] as const) {
	test(
		`${signal} during final diagnostics deletion reports status ${status} without success`,
		serviceCompositionTests,
		(t) => {
			const f = fixture(t);
			const hook = join(f.root, "removal-signal.mjs");
			writeFileSync(
				hook,
				`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
function interrupt(path) {
  if (!String(path).startsWith(process.env.TMPDIR + '/wallpaperdb-e2e-')) return;
  process.kill(process.pid, ${JSON.stringify(signal)});
  const deadline = Date.now() + 50;
  while (Date.now() < deadline) {}
}
const syncRemove = fs.rmSync;
fs.rmSync = (path, options) => { interrupt(path); return syncRemove(path, options); };
const asyncRemove = fs.promises.rm;
fs.promises.rm = async (path, options) => { interrupt(path); return await asyncRemove(path, options); };
syncBuiltinESMExports();`,
			);
			f.env.NODE_OPTIONS = `--import=${hook}`;
			const result = f.run("PACKAGE=test-utils");
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(
				new RegExp(`phase "diagnostics cleanup" failed, exit ${status}`),
			);
			expect(result.stdout).not.toMatch(
				/All requested E2E phases and cleanup passed/,
			);
			expect(
				spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
			).toBe(0);
		},
	);
}

async function browserFixture(
	t: TestContext & object,
	ready: boolean | "hang" = true,
) {
	const f = fixture(t);
	writeFileSync(
		join(f.root, "pnpm"),
		`#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync('calls.jsonl', JSON.stringify(['pnpm', ...args]) + String.fromCharCode(10));
process.exit(Number(process.env.TEST_AUTHORITY_EXIT || 0));
`,
		{ mode: 0o700 },
	);

	const server = createServer((_req, res) => {
		if (ready === "hang") return;
		res.writeHead(ready ? 200 : 503);
		res.end(ready ? "ok" : "gateway dependency unavailable");
	});
	t.onTestFinished(() => {
		server.closeAllConnections();
		server.close();
	});
	// Reserve another eight ports independently; startup itself is controlled by the Docker adapter.
	const ports: number[] = [];
	const reservations = [];
	for (let index = 0; index < 8; index++) {
		const reservation = createServer();
		await new Promise<void>((resolve) =>
			reservation.listen(0, "0.0.0.0", () => resolve()),
		);
		ports.push((reservation.address() as import("node:net").AddressInfo).port);
		reservations.push(reservation);
	}
	for (const reservation of reservations)
		await new Promise<void>((resolve) => reservation.close(() => resolve()));
	const keys = [
		"INGRESS_PORT",
		"POSTGRES_HOST_PORT",
		"S3_API_HOST_PORT",
		"NATS_HOST_PORT",
		"REDIS_HOST_PORT",
		"OPENSEARCH_HOST_PORT",
		"OTEL_HTTP_HOST_PORT",
		"OTEL_GRPC_HOST_PORT",
	];
	writeFileSync(
		join(f.root, ".worktree"),
		`COMPOSE_PROJECT_NAME=development\n${keys.map((key, index) => `${key}=${ports[index]}`).join("\n")}\n`,
	);
	const init = join(f.root, "infra/postgres/init");
	mkdirSync(init, { recursive: true, mode: 0o755 });
	writeFileSync(join(init, "00.sql"), "-- public initialization", {
		mode: 0o644,
	});
	chmodSync(init, 0o755);
	chmodSync(join(init, "00.sql"), 0o644);
	const environment: NodeJS.ProcessEnv = {
		CLERK_SECRET_KEY: "sk_test_private",
		CLERK_PUBLISHABLE_KEY: "pk_test_public",
		VITE_CLERK_PUBLISHABLE_KEY: "pk_test_public",
		CLERK_DOMAIN: "https://example.clerk.accounts.dev",
		CURSOR_SECRET: "private-cursor-secret-with-32-characters",
		USER_MEDIA_SERVICE_TOKEN: "private-service-token",
	};
	writeFileSync(
		join(f.root, "compose.json"),
		JSON.stringify({
			services: Object.fromEntries(
				[
					"web",
					"user",
					"ingestor",
					"gateway",
					"asset",
					"tags",
					"variant-generator",
					"color-extractor",
				].map((name) => [name, { environment }]),
			),
		}),
	);
	writeFileSync(
		join(f.root, "apps/web-e2e/.env"),
		"E2E_BASE_TEST_EMAIL=private@example.com\nE2E_BASE_TEST_PASSWORD=private-password\n",
	);
	f.env.E2E_READY_TIMEOUT = ready === "hang" ? "1" : ready ? "10" : "3";
	f.env.TEST_BROWSER_FIXTURE = "1";
	const playwright = join(f.root, "apps/web-e2e/node_modules/@playwright/test");
	mkdirSync(playwright, { recursive: true });
	writeFileSync(
		join(playwright, "index.js"),
		"exports.chromium = { executablePath: () => process.execPath };",
	);
	const runAsync = (...extra: string[]) =>
		new Promise<{ status: number | null; stdout: string; stderr: string }>(
			(resolve, reject) => {
				const child = spawn(
					"bash",
					[
						"-c",
						'ulimit -c 0; exec make "$@"',
						"browser-fixture",
						...f.args,
						...extra,
					],
					{
						cwd: f.root,
						env: f.env,
						detached: true,
					},
				);
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (data) => {
					stdout += data;
					if (
						!server.listening &&
						String(data).includes("Application fixture starting")
					)
						server.listen(ports[0], () =>
							writeFileSync(join(f.root, "fixture-server-ready"), "ready"),
						);
					f.onOutput?.(String(data), child);
				});
				child.stderr.on("data", (data) => {
					stderr += data;
				});
				child.on("error", reject);
				child.on("close", (status) => resolve({ status, stdout, stderr }));
			},
		);
	return Object.assign(f, { runAsync });
}

test(
	"owned browser Compose ignores developer profiles throughout startup and cleanup",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.COMPOSE_PROFILES = "admin,*";
		f.env.TEST_PROFILES_FILE = join(f.root, "profiles.jsonl");
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status, result.stderr).toBe(0);
		const observed = readFileSync(f.env.TEST_PROFILES_FILE, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(observed.some(({ args }) => args.includes("up"))).toBeTruthy();
		expect(observed.some(({ args }) => args.includes("down"))).toBeTruthy();
		for (const { profiles } of observed) expect(profiles).toBe("");
	},
);

test(
	"complete explicit E2E builds current images and releases its owned browser stack before container suites",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		const result = await f.runAsync();
		expect(result.status, result.stderr).toBe(0);
		const calls = f.calls();
		const build = calls.findIndex(
			(call) =>
				call.includes("build") &&
				call.includes("infra/docker-compose.apps.yml"),
		);
		const browser = calls.findIndex(
			(call) =>
				call[0] === "turbo" &&
				!call.includes("--dry=json") &&
				call.includes("--filter=@wallpaperdb/web-e2e"),
		);
		const cleanup = calls.findIndex(
			(call) =>
				call.includes("down") && call.includes("infra/docker-compose.yml"),
		);
		const containers = calls.findIndex(
			(call) =>
				call[0] === "turbo" &&
				!call.includes("--dry=json") &&
				call.includes("--filter=@wallpaperdb/test-utils"),
		);
		expect(
			build >= 0 &&
				browser > build &&
				cleanup > browser &&
				containers > cleanup,
		).toBeTruthy();
		const compose = calls.filter(
			(call) =>
				call.includes("compose") &&
				call.includes("-p") &&
				!call.includes("config"),
		);
		expect(
			compose.every((call) =>
				/^development-e2e-/.test(call[call.indexOf("-p") + 1]),
			),
		).toBeTruthy();
		expect(
			compose
				.filter((call) => call.includes("down"))
				.every((call) => call.includes("--volumes")),
		).toBeTruthy();
		expect(result.stdout).toMatch(
			/All requested E2E phases and cleanup passed/,
		);
	},
);

test(
	"browser command fixtures await observable startup even when startup takes over one second",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_UP_DELAY = "1100";
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status, result.stderr).toBe(0);
		expect(
			f
				.calls()
				.some((call) => call[0] === "turbo" && !call.includes("--dry=json")),
		).toBeTruthy();
	},
);

test(
	"cold infrastructure becomes healthy within the startup budget before dependent browser apps start",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_COLD_INFRA = "1";
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status, result.stderr).toBe(0);
		const calls = f.calls();
		const infrastructure = calls.findIndex(
			(call) =>
				call.includes("up") && call.includes("infra/docker-compose.yml"),
		);
		const applications = calls.findIndex(
			(call) =>
				call.includes("up") && call.includes("infra/docker-compose.apps.yml"),
		);
		expect(infrastructure >= 0 && applications > infrastructure).toBeTruthy();
		const timeout = Number(
			calls[infrastructure][
				calls[infrastructure].indexOf("--wait-timeout") + 1
			],
		);
		expect(
			timeout > 0 && timeout <= Number(f.env.E2E_READY_TIMEOUT),
		).toBeTruthy();
	},
);

test(
	"unhealthy required infrastructure prevents app and browser execution and releases the owned stack",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_COLD_INFRA = "1";
		f.env.TEST_INFRA_UNHEALTHY = "1";
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(
			/phase "infrastructure startup" failed, exit 24/,
		);
		const calls = f.calls();
		expect(
			!calls.some(
				(call) =>
					call.includes("up") && call.includes("infra/docker-compose.apps.yml"),
			),
		).toBeTruthy();
		expect(
			!calls.some(
				(call) => call[0] === "turbo" && !call.includes("--dry=json"),
			),
		).toBeTruthy();
		expect(
			calls.filter(
				(call) => call.includes("down") && call.includes("--volumes"),
			).length,
		).toBe(2);
		expect(spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status).toBe(
			0,
		);
		const directory = diagnosticsDirectory(result.stdout);
		t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	},
);

test(
	"a successfully completed one-shot does not fail long-running infrastructure readiness",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_FAST_ONE_SHOT = "1";
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status, result.stderr).toBe(0);
		const calls = f.calls();
		const initialization = calls.filter((call) => call.includes("nats-setup"));
		expect(initialization.length).toBe(1);
		expect(
			initialization[0].includes("run") && initialization[0].includes("--rm"),
		).toBeTruthy();
		const setup = calls.indexOf(initialization[0]);
		const applications = calls.findIndex(
			(call) =>
				call.includes("up") && call.includes("infra/docker-compose.apps.yml"),
		);
		expect(applications > setup).toBeTruthy();
	},
);

test(
	"failed one-shot setup preserves its failure and cleans up without starting browser apps",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_FAST_ONE_SHOT = "1";
		f.env.TEST_NATS_SETUP_EXIT = "28";
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(
			/phase "infrastructure startup" failed, exit 28/,
		);
		const calls = f.calls();
		expect(
			!calls.some(
				(call) =>
					call.includes("up") && call.includes("infra/docker-compose.apps.yml"),
			),
		).toBeTruthy();
		expect(
			!calls.some(
				(call) => call[0] === "turbo" && !call.includes("--dry=json"),
			),
		).toBeTruthy();
		expect(
			calls.filter(
				(call) => call.includes("down") && call.includes("--volumes"),
			).length,
		).toBe(2);
		expect(spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status).toBe(
			0,
		);
		const directory = diagnosticsDirectory(result.stdout);
		t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	},
);

function failRunLog(f: Pick<Fixture, "root" | "env">, line: string) {
	const hook = join(f.root, "full-diagnostics.mjs");
	writeFileSync(
		hook,
		`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const append = fs.appendFileSync;
fs.appendFileSync = (path, content, ...options) => {
  if (String(path).endsWith('/run.log') && String(content).includes(${JSON.stringify(line)}))
    throw Object.assign(new Error('fixture diagnostics filesystem is full'), { code: 'ENOSPC' });
  return append(path, content, ...options);
};
syncBuiltinESMExports();`,
	);
	f.env.NODE_OPTIONS = `--import=${hook}`;
}

test(
	"run-log write failure stops the detached child, tears down the owned stack, and releases the lock",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		failRunLog(f, "Browser fixture running");
		f.env.TEST_HOLD = "1";
		let pid: number | undefined;
		try {
			const result = await f.runAsync("PACKAGE=web-e2e");
			pid = Number(
				readFileSync(join(f.root, "active-fixture-child.pid!"), "utf8"),
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/phase "browser tests" failed, exit 1/);
			expect(result.stderr).toMatch(/run.log.*ENOSPC/);
			expect(result.stdout).not.toMatch(
				/All requested E2E phases and cleanup passed/,
			);
			expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
			const observedPid = pid;
			expect(() => process.kill(observedPid, 0)).toThrow(
				expect.objectContaining({ code: "ESRCH" }),
			);
			expect(
				spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
			).toBe(0);
		} finally {
			if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
			}
		}
	},
);

for (const browserStatus of [0, 23] as const) {
	test(
		`run-log failure during teardown preserves ${browserStatus ? "the original browser failure" : "the cleanup failure"}`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			failRunLog(f, "Cleanup fixture running");
			if (browserStatus) f.env.TEST_BROWSER_EXIT = String(browserStatus);
			f.env.TEST_HOLD_CLEANUP = "1";
			const result = await f.runAsync("PACKAGE=web-e2e");
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(
				new RegExp(
					`phase "${browserStatus ? "browser tests" : "browser cleanup"}" failed, exit ${browserStatus || 1}`,
				),
			);
			expect(result.stderr).toMatch(/run.log.*ENOSPC/);
			expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
			expect(result.stdout).not.toMatch(
				/All requested E2E phases and cleanup passed/,
			);
			const directory = diagnosticsDirectory(result.stdout);
			expect(existsSync(directory)).toBeTruthy();
		},
	);
}

for (const value of ["invalid", "0", "-1"] as const) {
	test(
		`invalid readiness timeout ${value} fails before building application images`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			f.env.E2E_READY_TIMEOUT = value;
			const result = await f.runAsync("PACKAGE=web-e2e");
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(
				/E2E_READY_TIMEOUT must be a positive number/,
			);
			expect(
				!f
					.calls()
					.some((call) => call.includes("build") || call.includes("up")),
			).toBeTruthy();
		},
	);
}

for (const browser of [false, true] as const) {
	test(
		`successful ${browser ? "browser" : "container-only"} runs remove their temporary diagnostics`,
		serviceCompositionTests,
		async (t) => {
			const f = browser
				? await browserFixture(t)
				: { ...fixture(t), runAsync: undefined };
			const result = f.runAsync
				? await f.runAsync("PACKAGE=web-e2e")
				: f.run("PACKAGE=test-utils");
			expect(result.status, result.stderr).toBe(0);
			const directory = diagnosticsDirectory(result.stdout);
			expect(
				!existsSync(directory),
				"successful runs must remove private temporary diagnostics",
			).toBeTruthy();
		},
	);
}

for (const buildFailure of [false, true] as const) {
	test(
		`owned application images are removed after ${buildFailure ? "a failed build" : "successful browser tests"} while pulled images are preserved`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			if (buildFailure) f.env.TEST_BUILD_EXIT = "37";
			const result = await f.runAsync("PACKAGE=web-e2e");
			expect(result.status === 0, result.stderr).toBe(!buildFailure);
			const teardown = f.calls().filter((call) => call.includes("down"));
			expect(teardown.length).toBe(2);
			const apps = teardown.find((call) =>
				call.includes("infra/docker-compose.apps.yml"),
			);
			assert.ok(apps, "Expected application cleanup");
			expect(apps[apps.indexOf("--rmi") + 1]).toBe("local");
			const infra = teardown.find((call) =>
				call.includes("infra/docker-compose.yml"),
			);
			assert.ok(infra, "Expected infrastructure cleanup");
			expect(infra).not.toContain("--rmi");
		},
	);
}

test(
	"readiness failure identifies affected services and endpoints, retains diagnostics, and cleans up without running tests",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t, false);
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/browser readiness.*exit 124/);
		expect(result.stderr).toMatch(
			/gateway readiness: http:\/\/localhost:\d+\/gateway\/ready -> HTTP 503/,
		);
		expect(result.stderr).toMatch(/gateway dependency unavailable/);
		expect(
			!f
				.calls()
				.some((call) => call[0] === "turbo" && !call.includes("--dry=json")),
		).toBeTruthy();
		expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
		const directory = diagnosticsDirectory(result.stdout);
		t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		expect(readFileSync(join(directory, "run.log"), "utf8")).toMatch(
			/gateway readiness/,
		);
		expect(readFileSync(join(directory, "apps.log"), "utf8")).not.toMatch(
			/private-password|sk_test_private/,
		);
	},
);

test(
	"readiness deadline cancels hanging HTTP probes and still cleans up",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t, "hang");
		const start = Date.now();
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/browser readiness.*exit 124/);
		expect(Date.now() - start < 8000).toBeTruthy();
		expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
	},
);

test(
	"browser task failure before Playwright starts preserves old reports without retaining them as current evidence",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_BEFORE_PLAYWRIGHT_EXIT = "41";
		for (const name of ["test-results", "playwright-report"] as const) {
			const directory = join(f.root, "apps/web-e2e", name);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "old.txt"), "previous browser run");
		}
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.stderr).toMatch(/browser tests.*exit 41/);
		const diagnostics = diagnosticsDirectory(result.stdout);
		for (const name of ["test-results", "playwright-report"] as const) {
			expect(!existsSync(join(diagnostics, name))).toBeTruthy();
			expect(
				readFileSync(join(f.root, "apps/web-e2e", name, "old.txt"), "utf8"),
			).toBe("previous browser run");
		}
		expect(existsSync(join(diagnostics, "apps.log"))).toBeTruthy();
		expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
	},
);

test(
	"failures before browser tests preserve old reports without copying them into new diagnostics",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_BUILD_EXIT = "23";
		for (const name of ["test-results", "playwright-report"] as const) {
			const directory = join(f.root, "apps/web-e2e", name);
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "old.txt"), "previous browser run");
		}
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.stderr).toMatch(/image build.*exit 23/);
		const diagnostics = diagnosticsDirectory(result.stdout);
		for (const name of ["test-results", "playwright-report"] as const) {
			expect(!existsSync(join(diagnostics, name))).toBeTruthy();
			expect(
				readFileSync(join(f.root, "apps/web-e2e", name, "old.txt"), "utf8"),
			).toBe("previous browser run");
		}
	},
);

for (const [name, settings, expectedPhase, status] of [
	[
		"build failure",
		{ TEST_BUILD_EXIT: "23" },
		"current-checkout image build",
		23,
	],
	["startup failure", { TEST_UP_EXIT: "24" }, "infrastructure startup", 24],
	["mount restriction", { TEST_MOUNT_EXIT: "25" }, "browser preflight", 25],
	["browser failure", { TEST_BROWSER_EXIT: "26" }, "browser tests", 26],
	["cleanup failure", { TEST_CLEANUP_EXIT: "29" }, "browser cleanup", 29],
	[
		"browser and cleanup failure",
		{ TEST_BROWSER_EXIT: "26", TEST_CLEANUP_EXIT: "29" },
		"browser tests",
		26,
	],
] as const) {
	test(
		`${name} preserves phase and status and attempts both cleanup steps`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			Object.assign(f.env, settings);
			const result = await f.runAsync();
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(
				new RegExp(`phase "${expectedPhase}" failed, exit ${status}`),
			);
			expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
			expect(
				!f
					.calls()
					.some(
						(call) =>
							call[0] === "turbo" &&
							!call.includes("--dry=json") &&
							call.includes("--filter=@wallpaperdb/test-utils"),
					),
			).toBeTruthy();
			expect(result.stdout + result.stderr).not.toMatch(
				/All requested E2E phases and cleanup passed|private-password|sk_test_private/,
			);
			if (settings.TEST_CLEANUP_EXIT)
				expect(result.stderr).toMatch(/Cleanup failed for apps, exit 29/);
			const directory = diagnosticsDirectory(result.stdout);
			t.onTestFinished(() =>
				rmSync(directory, { recursive: true, force: true }),
			);
			if (settings.TEST_BROWSER_EXIT)
				expect(
					readFileSync(join(directory, "test-results/trace.zip"), "utf8"),
				).toBe("retained browser artifact");
			// The command releases shared ownership even after a failure.
			expect(
				spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
			).toBe(0);
		},
	);
}

for (const kind of [
	"credentials",
	"Chromium",
	"public init directory",
	"public init file",
	"existing project",
] as const) {
	test(
		`preflight rejects ${kind} before any image build or stack startup`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			if (kind === "credentials")
				writeFileSync(join(f.root, "apps/web-e2e/.env"), "");
			if (kind === "Chromium")
				writeFileSync(
					join(f.root, "apps/web-e2e/node_modules/@playwright/test/index.js"),
					'exports.chromium = { executablePath: () => "/missing-chromium" };',
				);
			if (kind === "public init directory")
				chmodSync(join(f.root, "infra/postgres/init"), 0o700);
			if (kind === "public init file")
				chmodSync(join(f.root, "infra/postgres/init/00.sql"), 0o600);
			if (kind === "existing project") f.env.TEST_EXISTING = "1";
			const result = await f.runAsync("PACKAGE=web-e2e");
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/browser preflight/);
			expect(
				!f
					.calls()
					.some(
						(call) =>
							call.includes("build") ||
							call.includes("up") ||
							call.includes("down"),
					),
			).toBeTruthy();
		},
	);
}

for (const [service, key, value] of [
	["ingestor", "CLERK_PUBLISHABLE_KEY", "pk_live_other"],
	["user", "CLERK_PUBLISHABLE_KEY", "pk_live_other"],
	["web", "VITE_CLERK_PUBLISHABLE_KEY", "pk_live_other"],
	["user", "CLERK_PUBLISHABLE_KEY", "pk_test_other_instance"],
	["web", "VITE_CLERK_PUBLISHABLE_KEY", "pk_test_other_instance"],
] as const) {
	test(
		`Clerk preflight rejects incompatible ${service} ${key} before building`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			const path = join(f.root, "compose.json");
			const config = JSON.parse(readFileSync(path, "utf8"));
			config.services[service].environment[key] = value;
			writeFileSync(path, JSON.stringify(config));
			const result = await f.runAsync("PACKAGE=web-e2e");
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/browser preflight/);
			expect(result.stderr).toMatch(
				/development pk_test_|publishable keys must match/,
			);
			expect(
				!f
					.calls()
					.some(
						(call) =>
							call[0] === "docker" &&
							(call.includes("build") ||
								call.includes("up") ||
								call.includes("run")),
					),
			).toBeTruthy();
			expect(result.stdout + result.stderr).not.toMatch(
				/pk_live_other|pk_test_other_instance/,
			);
		},
	);
}

test(
	"terminal hangup cleans its owned stack, stops its detached child, and releases the lock",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_HOLD = "1";
		f.onOutput = (
			output: string | string[],
			child: import("node:child_process").ChildProcessWithoutNullStreams,
		) => {
			if (output.includes("Browser fixture running"))
				signalFixtureGroup(child, "SIGHUP");
		};
		let pid: number | undefined;
		try {
			const result = await f.runAsync("PACKAGE=web-e2e");
			pid = Number(
				readFileSync(join(f.root, "active-fixture-child.pid!"), "utf8"),
			);
			expect(result.stderr).toMatch(/browser tests.*exit 129/);
			expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
			const observedPid = pid;
			expect(() => process.kill(observedPid, 0)).toThrow(
				expect.objectContaining({ code: "ESRCH" }),
			);
			expect(
				spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
			).toBe(0);
		} finally {
			if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
			}
		}
	},
);

test(
	"interruption cleans its owned stack and releases the lock",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_HOLD = "1";
		f.onOutput = (
			output: string | string[],
			child: import("node:child_process").ChildProcessWithoutNullStreams,
		) => {
			if (output.includes("Browser fixture running"))
				signalFixtureGroup(child, "SIGTERM");
		};
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/browser tests.*exit 143/);
		expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
		expect(spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status).toBe(
			0,
		);
	},
);

test(
	"interruption kills an E2E descendant retaining the lease after its parent exits",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_STUBBORN_DESCENDANT = "1";
		let pid: number | undefined;
		t.onTestFinished(() => {
			if (pid) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		});
		f.onOutput = (
			output: string | string[],
			child: import("node:child_process").ChildProcessWithoutNullStreams,
		) => {
			if (output.includes("Browser fixture running")) {
				pid = Number(
					readFileSync(join(f.root, "stubborn-descendant.pid"), "utf8"),
				);
				signalFixtureGroup(child, "SIGTERM");
			}
		};
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status).not.toBe(0);
		expect(spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status).toBe(
			0,
		);
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			expect(stat.slice(stat.lastIndexOf(")") + 2)).toMatch(/^Z /);
		} catch (caught) {
			const error = caught as NodeJS.ErrnoException & { status?: number };
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	},
);

test(
	"interruption during successful browser cleanup finishes teardown and reports the cleanup phase",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_HOLD_CLEANUP = "1";
		f.onOutput = (
			output: string | string[],
			child: import("node:child_process").ChildProcessWithoutNullStreams,
		) => {
			if (output.includes("Cleanup fixture running"))
				signalFixtureGroup(child, "SIGTERM");
		};
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.stderr).toMatch(/phase "browser cleanup" failed, exit 143/);
		expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
		expect(spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status).toBe(
			0,
		);
		expect(result.stdout).not.toMatch(
			/All requested E2E phases and cleanup passed/,
		);
	},
);

test(
	"concurrent worktrees wait visibly within a deadline and cannot overlap owned Docker work",
	serviceCompositionTests,
	async (t) => {
		const owner = await browserFixture(t);
		const contender = fixture(t);
		contender.env.E2E_LOCK_FILE = owner.env.E2E_LOCK_FILE;
		contender.env.E2E_LOCK_TIMEOUT = "1";
		owner.env.TEST_HOLD = "1";
		let waiting: SpawnSyncReturns<string> | undefined;
		owner.onOutput = (
			output: string | string[],
			child: import("node:child_process").ChildProcessWithoutNullStreams,
		) => {
			if (!output.includes("Browser fixture running")) return;
			waiting = contender.run("PACKAGE=test-utils");
			signalFixtureGroup(child, "SIGTERM");
		};
		await owner.runAsync("PACKAGE=web-e2e");
		assert.ok(waiting, "Expected a contender result");
		expect(waiting.status).not.toBe(0);
		expect(waiting.stdout).toMatch(/Docker host lock busy/);
		expect(waiting.stderr).toMatch(/lock timed out/);
		expect(!existsSync(join(contender.root, "calls.jsonl"))).toBeTruthy();
		expect(contender.run("PACKAGE=test-utils").status).toBe(0);
	},
);

test(
	"test-runner dry flags cannot bypass a lock held by another worktree",
	serviceCompositionTests,
	async (t) => {
		const owner = await browserFixture(t);
		const contender = fixture(t);
		contender.env.E2E_LOCK_FILE = owner.env.E2E_LOCK_FILE;
		contender.env.E2E_LOCK_TIMEOUT = "1";
		owner.env.TEST_HOLD = "1";
		let waiting: SpawnSyncReturns<string> | undefined;
		owner.onOutput = (
			output: string | string[],
			child: import("node:child_process").ChildProcessWithoutNullStreams,
		) => {
			if (!output.includes("Browser fixture running")) return;
			waiting = contender.run("PACKAGE=test-utils", "ARGS=--dry-run");
			signalFixtureGroup(child, "SIGTERM");
		};
		await owner.runAsync("PACKAGE=web-e2e");
		assert.ok(waiting, "Expected a contender result");
		expect(waiting.status).not.toBe(0);
		expect(waiting.stderr).toMatch(/lock timed out/);
		expect(!existsSync(join(contender.root, "calls.jsonl"))).toBeTruthy();
		const inspection = contender.run("TURBO_FLAGS=--dry=json");
		expect(inspection.status, inspection.stderr).toBe(0);
		expect(JSON.parse(inspection.stdout).tasks.length > 0).toBeTruthy();
		expect(
			!contender.calls().some((call) => call[0] === "docker"),
		).toBeTruthy();
	},
);

test(
	"occupied worktree ingress fails early without altering the existing listener or any stack",
	serviceCompositionTests,
	async (t) => {
		const listener = createServer();
		await new Promise<void>((resolve) =>
			listener.listen(0, "0.0.0.0", () => resolve()),
		);
		t.onTestFinished(() => {
			listener.close();
		});
		// Keep this port occupied while the fixture chooses its other distinct ports.
		const f = await browserFixture(t);
		const worktree = join(f.root, ".worktree");
		writeFileSync(
			worktree,
			readFileSync(worktree, "utf8").replace(
				/INGRESS_PORT=\d+/,
				`INGRESS_PORT=${(listener.address() as import("node:net").AddressInfo).port}`,
			),
		);
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(
			/INGRESS_PORT=.*unavailable.*Preserve the existing stack/,
		);
		expect(listener.listening).toBeTruthy();
		expect(
			!f
				.calls()
				.some(
					(call) =>
						call.includes("build") ||
						call.includes("up") ||
						call.includes("down"),
				),
		).toBeTruthy();
	},
);

test(
	"hosted browser and container selections enforce failures using their externally managed dependencies",
	serviceCompositionTests,
	(t) => {
		const f = fixture(t);
		f.env.GITHUB_ACTIONS = "true";
		f.env.TEST_BROWSER_EXIT = "26";
		f.env.TEST_CONTAINER_EXIT = "27";
		const browser = f.run("PACKAGE=web-e2e");
		const containers = f.run("TURBO_FLAGS=--filter=!@wallpaperdb/web-e2e");
		expect(browser.status).not.toBe(0);
		expect(containers.status).not.toBe(0);
		expect(browser.stderr).toMatch(/Error 26/);
		expect(containers.stderr).toMatch(/Error 27/);
		expect(!f.calls().some((call) => call[0] === "docker")).toBeTruthy();
		const workflow = readFileSync(
			join(repository, ".github/workflows/e2e.yml"),
			"utf8",
		);
		expect(workflow).toMatch(/pull_request:/);
		const steps = workflow.split(/^ {6}- /m).slice(1);
		for (const command of [
			"make test-e2e PACKAGE=web-e2e",
			"make test-e2e TURBO_FLAGS='--filter=!@wallpaperdb/web-e2e'",
		]) {
			expect(
				steps.some((step) => {
					const script = step.match(/^ {8}run: \|\n(?: {10}[^\n]*\n)*/m)?.[0];
					return (
						step.split("\n").includes(`        run: ${command}`) ||
						script?.endsWith(`          fi\n          ${command}\n`)
					);
				}),
			).toBe(true);
		}
		const workflowWithoutCaptureErrorHandling = workflow.replace(
			/^ {8}continue-on-error: true\n(?= {8}uses: \.\/\.github\/actions\/(?:start|finish)-ci-performance$)/gm,
			"",
		);
		expect(workflowWithoutCaptureErrorHandling).not.toMatch(
			/continue-on-error/,
		);
	},
);

test(
	"explicit container-only selection preserves test arguments and FORCE without starting Compose",
	serviceCompositionTests,
	(t) => {
		const f = fixture(t);
		const result = f.run(
			"PACKAGE=test-utils",
			"ARGS=test/storage.test.ts",
			"FORCE=1",
		);
		expect(result.status, result.stderr).toBe(0);
		const calls = f.calls();
		expect(
			calls.some(
				(call) =>
					call.includes("--filter=@wallpaperdb/test-utils") &&
					call.includes("test/storage.test.ts") &&
					call.includes("--force"),
			),
		).toBeTruthy();
		expect(
			calls.some((call) => call[0] === "docker" && call[1] === "info"),
		).toBeTruthy();
		expect(!calls.some((call) => call.includes("compose"))).toBeTruthy();
		expect(result.stdout).toMatch(/Container E2E/);
	},
);

for (const [signal, status] of [
	["SIGKILL", 137],
	["SIGUSR2", 140],
] as const) {
	test(
		`a child terminated by ${signal} retains exit status ${status}`,
		serviceCompositionTests,
		(t) => {
			const f = fixture(t);
			f.env.TEST_CHILD_SIGNAL = signal;
			const result = f.run("PACKAGE=test-utils");
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(
				new RegExp(`phase "container tests" failed, exit ${status}`),
			);
			expect(
				spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
			).toBe(0);
		},
	);
}

for (const mode of ["lines", "unterminated", "progress"] as const) {
	test(
		`verbose ${mode} stdout and stderr remain streamed under a bounded runner heap`,
		serviceCompositionTests,
		(t) => {
			const f = fixture(t);
			f.env.TEST_VERBOSE_OUTPUT = mode;
			f.env.NODE_OPTIONS = "--max-old-space-size=32";
			const output = openSync(join(f.root, "output.log"), "w+");
			try {
				const result = spawnSync(
					"bash",
					[
						"-c",
						'ulimit -c 0; exec "$@"',
						"bounded-output",
						"make",
						...f.args,
						"PACKAGE=test-utils",
					],
					{
						cwd: f.root,
						env: f.env,
						stdio: ["ignore", output, output],
						timeout: 30_000,
					},
				);
				const header = Buffer.alloc(4096);
				readSync(output, header, 0, header.length, 0);
				const tail = Buffer.alloc(4096);
				readSync(
					output,
					tail,
					0,
					tail.length,
					Math.max(0, statSync(join(f.root, "output.log")).size - tail.length),
				);
				expect(result.status, result.error?.message ?? tail.toString()).toBe(0);
				const directory = diagnosticsDirectory(header.toString());
				if (mode === "unterminated") {
					expect(tail.toString()).toMatch(/Omitted output line longer than/);
					expect(
						statSync(join(f.root, "output.log")).size < 128 * 1024,
					).toBeTruthy();
				} else
					expect(
						statSync(join(f.root, "output.log")).size >=
							64 * 1024 * 1024 - 1024,
					).toBeTruthy();
				expect(!existsSync(directory)).toBeTruthy();
				expect(
					spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
				).toBe(0);
			} finally {
				closeSync(output);
			}
		},
	);
}

test(
	"a complete run suggests the container suite that actually failed",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_FAILED_PACKAGE = "@wallpaperdb/testcontainers";
		const result = await f.runAsync();
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/phase "container tests" failed, exit 27/);
		expect(result.stderr).toMatch(
			/Focused rerun: make test-e2e PACKAGE=testcontainers/,
		);
		const executions = f
			.calls()
			.filter((call) => call[0] === "turbo" && !call.includes("--dry=json"));
		expect(
			executions.map((call) =>
				call.filter((arg: string) => arg.startsWith("--filter=")),
			),
		).toStrictEqual([
			["--filter=@wallpaperdb/web-e2e"],
			["--filter=@wallpaperdb/test-utils"],
			["--filter=@wallpaperdb/testcontainers"],
		]);
	},
);

test(
	"overlapping credentials are fully redacted in console and retained diagnostics",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		mkdirSync(join(f.root, "apps/ingestor"), { recursive: true });
		writeFileSync(
			join(f.root, "apps/ingestor/.env"),
			"A_TOKEN=fixture-overlap\nZ_TOKEN=fixture-overlap-private-suffix\n",
		);
		f.env.TEST_LOG_MESSAGE = "fixture-overlap-private-suffix fixture-overlap";
		f.env.TEST_BROWSER_EXIT = "23";
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.stderr).toMatch(/browser tests.*exit 23/);
		const directory = diagnosticsDirectory(result.stdout);
		for (const text of [
			result.stdout + result.stderr,
			readFileSync(join(directory, "apps.log"), "utf8"),
			readFileSync(join(directory, "infra.log"), "utf8"),
			readFileSync(join(directory, "run.log"), "utf8"),
		] as const) {
			expect(text).not.toMatch(/fixture-overlap|private-suffix/);
		}
	},
);

for (const failed of [false, true] as const) {
	test(
		`relative TMPDIR keeps browser artifacts owned on ${failed ? "failure" : "success"}`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			f.env.TMPDIR = ".";
			f.env.TEST_PACKAGE_CWD = "1";
			if (failed) f.env.TEST_BROWSER_EXIT = "23";
			const result = await f.runAsync("PACKAGE=web-e2e");
			expect(result.status, result.stderr).toBe(failed ? 2 : 0);
			const directory = diagnosticsDirectory(result.stdout);
			expect(isAbsolute(directory), directory).toBeTruthy();
			expect(directory.startsWith(`${f.root}/wallpaperdb-e2e-`)).toBeTruthy();
			if (failed)
				expect(
					readFileSync(join(directory, "test-results/trace.zip"), "utf8"),
				).toBe("retained browser artifact");
			else expect(!existsSync(directory)).toBeTruthy();
			expect(
				readdirSync(join(f.root, "apps/web-e2e")).filter((name) =>
					name.startsWith("wallpaperdb-e2e-"),
				),
			).toStrictEqual([]);
		},
	);
}

for (const [signal, status, browserStatus] of [
	["SIGHUP", 129, 0],
	["SIGINT", 130, 0],
	["SIGTERM", 143, 0],
	["SIGTERM", 143, 26],
] as const) {
	test(
		`${signal} during failed cleanup preserves ${browserStatus ? "the prior browser failure" : "the interruption"}`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			f.env.TEST_HOLD_CLEANUP = "1";
			f.env.TEST_CLEANUP_EXIT = "29";
			if (browserStatus) f.env.TEST_BROWSER_EXIT = String(browserStatus);
			f.onOutput = (
				output: string | string[],
				child: import("node:child_process").ChildProcessWithoutNullStreams,
			) => {
				if (output.includes("Cleanup fixture running"))
					signalFixtureGroup(child, signal);
			};
			const result = await f.runAsync("PACKAGE=web-e2e");
			expect(result.stderr).toMatch(
				new RegExp(
					`phase "${browserStatus ? "browser tests" : "browser cleanup"}" failed, exit ${browserStatus || status}`,
				),
			);
			expect(result.stderr).toMatch(/Cleanup failed for apps, exit 29/);
			expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
			expect(
				spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
			).toBe(0);
			expect(result.stdout).not.toMatch(
				/All requested E2E phases and cleanup passed/,
			);
		},
	);
}

for (const [stream, keepOpen] of [
	["stdout", false],
	["stderr", false],
	["stdout", true],
	["stderr", true],
] as const) {
	test(`a closed ${stream} consumer ${keepOpen ? "stops active browser work" : "handles a finite producer"} and completes owned teardown`, {
		...serviceCompositionTests,
		timeout: 10_000,
	}, async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_HOLD = "1";
		f.env.TEST_PIPE_STREAM = stream;
		f.env.TEST_PIPE_KEEP_OPEN = keepOpen ? "1" : "";
		f.onOutput = (
			output: string | string[],
			child: import("node:child_process").ChildProcessWithoutNullStreams,
		) => {
			if (!output.includes("Browser fixture running")) return;
			child[stream].once("close", () =>
				writeFileSync(join(f.root, "pipe-consumer-closed"), "closed"),
			);
			child[stream].destroy();
		};
		let pid: number | undefined;
		try {
			const result = await f.runAsync("PACKAGE=web-e2e");
			pid = Number(
				readFileSync(join(f.root, "active-fixture-child.pid!"), "utf8"),
			);
			expect(result.status).not.toBe(0);
			expect(f.calls().filter((call) => call.includes("down")).length).toBe(2);
			const observedPid = pid;
			expect(() => process.kill(observedPid, 0)).toThrow(
				expect.objectContaining({ code: "ESRCH" }),
			);
			const directory = diagnosticsDirectory(result.stdout);
			const log = readFileSync(join(directory, "run.log"), "utf8");
			expect(log).toMatch(/Console output failed.*EPIPE/);
			expect(log).toMatch(
				/phase "(?:browser tests|browser cleanup)" failed, exit 1/,
			);
			expect(result.stdout + result.stderr).not.toMatch(/Unhandled/);
			expect(
				spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
			).toBe(0);
		} finally {
			if (!pid && existsSync(join(f.root, "active-fixture-child.pid!")))
				pid = Number(
					readFileSync(join(f.root, "active-fixture-child.pid!"), "utf8"),
				);
			if (pid !== undefined && Number.isInteger(pid) && pid > 0) {
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
			}
		}
	});
}

for (const [capture, stream, browserStatus] of [
	["logs", "stdout", 0],
	["logs", "stderr", 23],
	["logs", "both", 0],
	["config", "stdout", 0],
] as const) {
	test(`oversized ${capture} ${stream} capture fails safely${browserStatus ? " without replacing the browser failure" : ""}`, {
		...serviceCompositionTests,
		timeout: 15_000,
	}, async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_LARGE_CAPTURE = capture;
		f.env.TEST_CAPTURE_STREAM = stream;
		f.env.NODE_OPTIONS = "--max-old-space-size=32";
		if (browserStatus) f.env.TEST_BROWSER_EXIT = String(browserStatus);
		try {
			const result = await f.runAsync("PACKAGE=web-e2e");
			expect(result.status).not.toBe(0);
			expect(result.stderr).not.toMatch(/heap out of memory|FATAL ERROR/);
			expect(result.stderr).toMatch(/Capture exceeded 1048576 bytes/);
			expect(result.stderr).toMatch(
				new RegExp(
					`phase "${browserStatus ? "browser tests" : capture === "logs" ? "browser cleanup" : "browser preflight"}" failed, exit ${browserStatus || 1}`,
				),
			);
			const calls = f.calls();
			expect(calls.filter((call) => call.includes("down")).length).toBe(
				capture === "logs" ? 2 : 0,
			);
			if (capture === "logs")
				expect(calls.filter((call) => call.includes("logs")).length).toBe(2);
			if (capture === "config")
				expect(
					!calls.some((call) => call.includes("build") || call.includes("up")),
				).toBeTruthy();
			const directory = diagnosticsDirectory(result.stdout);
			expect(existsSync(join(directory, "run.log"))).toBeTruthy();
			expect(result.stdout).not.toMatch(
				/All requested E2E phases and cleanup passed/,
			);
			for (const name of ["apps", "infra"] as const) {
				const pidFile = join(f.root, `capture-fixture-${name}.pid`);
				if (existsSync(pidFile))
					expect(() =>
						process.kill(Number(readFileSync(pidFile, "utf8")), 0),
					).toThrow(expect.objectContaining({ code: "ESRCH" }));
			}
			expect(
				spawnSync("flock", ["-n", f.env.E2E_LOCK_FILE, "true"]).status,
			).toBe(0);
		} finally {
			for (const name of ["apps", "infra"] as const) {
				const pidFile = join(f.root, `capture-fixture-${name}.pid`);
				if (existsSync(pidFile)) {
					try {
						process.kill(-Number(readFileSync(pidFile, "utf8")), "SIGKILL");
					} catch {}
				}
			}
		}
	});
}

for (const kind of ["existing data", "symbolic link", "hard link"] as const) {
	test(
		`unsafe lock target ${kind} is rejected without modifying existing data`,
		serviceCompositionTests,
		(t) => {
			const f = fixture(t);
			const target = join(f.root, ".env");
			writeFileSync(target, "PRIVATE_FIXTURE_VALUE=preserved\n");
			const before = statSync(target);
			const selected =
				kind === "existing data" ? target : join(f.root, "selected.lock");
			if (kind === "symbolic link") symlinkSync(target, selected);
			if (kind === "hard link") linkSync(target, selected);
			f.env.E2E_LOCK_FILE = selected;
			const result = f.run("PACKAGE=test-utils");
			expect(readFileSync(target, "utf8")).toBe(
				"PRIVATE_FIXTURE_VALUE=preserved\n",
			);
			expect(statSync(target).mtimeMs).toBe(before.mtimeMs);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/Unsafe Docker host lock target/);
			expect(result.stderr).toMatch(
				/Focused rerun: make test-e2e PACKAGE=test-utils/,
			);
			expect(!existsSync(join(f.root, "calls.jsonl"))).toBeTruthy();
		},
	);
}

test(
	"a FIFO lock target is rejected without blocking or starting Docker",
	serviceCompositionTests,
	(t) => {
		const f = fixture(t);
		const selected = join(f.root, "unsafe.fifo");
		expect(spawnSync("mkfifo", [selected]).status).toBe(0);
		f.env.E2E_LOCK_FILE = selected;
		const result = f.run("PACKAGE=test-utils");
		expect(result.error).toBe(undefined);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/Unsafe Docker host lock target/);
		expect(statSync(selected).isFIFO()).toBeTruthy();
		expect(!existsSync(join(f.root, "calls.jsonl"))).toBeTruthy();
	},
);

for (const failure of ["none", "build", "browser"] as const) {
	test(
		`browser credentials reach only its suite child during ${failure === "none" ? "a complete run" : `${failure} failure`}`,
		serviceCompositionTests,
		async (t) => {
			const f = await browserFixture(t);
			f.env.TEST_OBSERVE_CHILD_ENV = "1";
			f.env.CLERK_SECRET_KEY = "sk_test_parent_override";
			f.env.E2E_BASE_TEST_EMAIL = "override@example.test";
			f.env.E2E_BASE_TEST_PASSWORD = "override-fixture-password";
			if (failure === "build") f.env.TEST_BUILD_EXIT = "23";
			if (failure === "browser") f.env.TEST_BROWSER_EXIT = "26";
			const result = await f.runAsync();
			expect(result.status, result.stderr).toBe(failure === "none" ? 0 : 2);
			const directory = diagnosticsDirectory(result.stdout);
			const observed = readFileSync(join(f.root, "child-env.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			let browserCalls = 0;
			for (const entry of observed) {
				const browser =
					entry.kind === "turbo" &&
					!entry.args.includes("--dry=json") &&
					entry.args.includes("--filter=@wallpaperdb/web-e2e");
				if (browser) browserCalls++;
				expect(
					entry.values,
					JSON.stringify({ kind: entry.kind, args: entry.args }),
				).toStrictEqual(
					browser
						? {
								CLERK_SECRET_KEY: "sk_test_private",
								E2E_BASE_TEST_EMAIL: "override@example.test",
								E2E_BASE_TEST_PASSWORD: "override-fixture-password",
								E2E_ARTIFACTS_DIR: directory,
							}
						: {
								CLERK_SECRET_KEY: null,
								E2E_BASE_TEST_EMAIL: null,
								E2E_BASE_TEST_PASSWORD: null,
								E2E_ARTIFACTS_DIR: null,
							},
				);
			}
			expect(browserCalls).toBe(failure === "build" ? 0 : 1);
			expect(
				observed.some(
					(entry) => entry.kind === "docker" && entry.args.includes("down"),
				),
			).toBeTruthy();
		},
	);
}

test(
	"browser setup provisions its exact HTTP origin before building the stack",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status, result.stderr).toBe(0);
		const calls = f.calls();
		const provision = calls.findIndex(
			(call) => call[0] === "pnpm" && call.includes("dev:configure"),
		);
		const build = calls.findIndex(
			(call) =>
				call.includes("build") &&
				call.includes("infra/docker-compose.apps.yml"),
		);
		expect(provision >= 0 && build > provision).toBeTruthy();
		expect(calls[provision]).toContain("--authorized-origin");
		const ingressPort = /^INGRESS_PORT=(\d+)/m.exec(
			readFileSync(join(f.root, ".worktree"), "utf8"),
		)?.[1];
		expect(calls[provision]).toContain(
			`http://wallpaperdb-http.test:${ingressPort}`,
		);
	},
);

test(
	"failed origin provisioning stops before building or starting the stack",
	serviceCompositionTests,
	async (t) => {
		const f = await browserFixture(t);
		f.env.TEST_AUTHORITY_EXIT = "42";
		const result = await f.runAsync("PACKAGE=web-e2e");
		expect(result.status, result.stderr).not.toBe(0);
		expect(result.stderr).toMatch(/Error 42/);
		expect(
			f.calls().some((call) => call.includes("build") || call.includes("up")),
		).toBe(false);
	},
);
