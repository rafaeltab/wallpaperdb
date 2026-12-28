import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type TestContext } from "vitest";
import { stackInputs } from "../lib/stack-inputs.ts";

const script = new URL("../verify.ts", import.meta.url).pathname;

// A stand-in docker CLI: logs every call, simulates ps/ls queries, failures,
// and optionally starts a local readiness server on `apps up`.
const fakeDocker = `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_CALLS, args.join(" ") + "\\n");
if (process.env.FAKE_DOCKER_FAIL && args.join(" ").includes(process.env.FAKE_DOCKER_FAIL)) {
	process.stderr.write("simulated docker failure\\n");
	process.exit(1);
}
if (args.includes("-q")) {
	process.stdout.write(process.env.FAKE_DOCKER_RESOURCES || "");
	process.exit(0);
}
if (args[0] === "ps" && args.includes("{{.Names}}")) {
	process.stdout.write(process.env.FAKE_DOCKER_INGRESS_OWNER || "");
	process.exit(0);
}
if (process.env.FAKE_DOCKER_START_READY_PORT && args.includes("infra/docker-compose.apps.yml") && args.includes("up")) {
	const port = Number(process.env.FAKE_DOCKER_START_READY_PORT);
	const child = spawn(
		process.execPath,
		["-e", "require('node:http').createServer((_, r) => { r.statusCode = 200; r.end('ok'); }).listen(" + port + ", '127.0.0.1');"],
		{ detached: true, stdio: "ignore" },
	);
	child.unref();
	if (process.env.FAKE_DOCKER_READY_PID_FILE) {
		writeFileSync(process.env.FAKE_DOCKER_READY_PID_FILE, String(child.pid));
	}
}
`;

const fakeGit = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "rev-parse") process.stdout.write("abc1234567890\\n");
if (args[0] === "status") process.stdout.write(process.env.FAKE_GIT_STATUS || "");
`;

const fakeMake = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
appendFileSync(process.env.FAKE_MAKE_CALLS, process.argv.slice(2).join(" ") + "\\n");
`;

const fakePlaywrightModule = `
const { mkdirSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
module.exports = {
	expect: (value) => ({ toBe: (expected) => { if (value !== expected) throw new Error("Expected " + expected + " got " + value); } }),
	chromium: {
		async launch() {
			return {
				async newContext(options) {
					if (options.storageState && process.env.FAKE_REFUSE_SESSION) throw new Error("Refused " + options.storageState.session);
					const videoDir = options && options.recordVideo && options.recordVideo.dir;
					const contextHandlers = {};
					return {
						async exposeBinding() {},
						async addInitScript() {},
						async storageState({ path } = {}) {
							const state = { session: "signed-in-session" };
							if (path) writeFileSync(path, JSON.stringify(state));
							return state;
						},
						on(event, fn) { contextHandlers[event] = fn; },
						emit(event, payload) { contextHandlers[event](payload); },
						tracing: {
							async start() {},
							async stop({ path }) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "trace"); },
						},
						async newPage() {
							const handlers = {};
							return {
								video() { return { path: async () => join(videoDir, "raw.webm") }; },
								on(event, fn) { handlers[event] = fn; },
								emit(event, payload) { if (handlers[event]) handlers[event](payload); },
								url() { return "http://localhost/web/upload"; },
								async goto() {},
								getByTestId() { return {
									async fill(value) { if (process.env.FAKE_REFUSE_INPUT === value) throw new Error("Can't type " + value + " here"); },
									async click() {},
								}; },
								async waitForURL() {},
								async screenshot({ path }) { writeFileSync(path, "png"); },
								locator() { return { async ariaSnapshot() { return "- document: ok\\n"; } }; },
							};
						},
						async close() {
							if (videoDir) writeFileSync(join(videoDir, "raw.webm"), "webm");
						},
					};
				},
				async close() { console.log("browser closed"); },
			};
		},
	},
};
`;

// Answers for Clerk, so a drive can sign in without the network.
const fakeClerk = `
const real = globalThis.fetch;
globalThis.fetch = (url, options) => String(url).startsWith("https://api.clerk.com/")
	? Promise.resolve(Response.json([{ id: "user_1", bypass_client_trust: true, email_addresses: [{ email_address: "ada@example.com" }] }]))
	: real(url, options);
`;

async function freePorts(count: number) {
	const servers: Server[] = [];
	const ports: number[] = [];
	for (let index = 0; index < count; index += 1) {
		const server = createServer();
		await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Expected TCP port.");
		ports.push(address.port);
		servers.push(server);
	}
	await Promise.all(
		servers.map(
			(server) => new Promise<void>((done) => server.close(() => done())),
		),
	);
	return ports;
}

export async function startReadyServer(
	t: TestContext,
	port: number,
	page = "ok",
) {
	const server = createHttpServer((_req, res) => {
		res.setHeader("content-type", "text/html");
		res.end(page);
	});
	await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
	t.onTestFinished(
		() => new Promise<void>((done) => server.close(() => done())),
	);
}

export async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-verify-test-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "checkout");
	const bin = join(root, "bin");
	const home = join(root, "home");
	for (const directory of [checkout, bin, home])
		mkdirSync(directory, { recursive: true });
	const ports = await freePorts(8);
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
		join(checkout, ".worktree"),
		[
			"COMPOSE_PROJECT_NAME=wallpaperdb-test",
			...keys.map((key, index) => `${key}=${ports[index]}`),
		].join("\n"),
	);
	writeFileSync(join(bin, "docker"), fakeDocker);
	chmodSync(join(bin, "docker"), 0o755);
	writeFileSync(join(bin, "git"), fakeGit);
	chmodSync(join(bin, "git"), 0o755);
	writeFileSync(join(bin, "make"), fakeMake);
	chmodSync(join(bin, "make"), 0o755);
	const authority = join(checkout, "apps", "asset", ".authority.json");
	const authorize = (origins: string[]) => {
		mkdirSync(join(authority, ".."), { recursive: true });
		writeFileSync(
			authority,
			JSON.stringify({
				identityProviders: { clerk: { authorizedParties: origins } },
			}),
		);
	};
	authorize([`http://localhost:${ports[0]}`]);
	const calls = join(root, "calls");
	const makeCalls = join(root, "make-calls");
	writeFileSync(calls, "");
	writeFileSync(makeCalls, "");
	const project = join(home, "wallpaperdb-test-verify");
	return {
		root,
		home,
		checkout,
		ports,
		authorize,
		stateFile: join(project, "state.json"),
		evidence: join(project, "evidence"),
		traces: join(`${home}-traces`, "wallpaperdb-test-verify"),
		calls: () => readFileSync(calls, "utf8"),
		makeCalls: () => readFileSync(makeCalls, "utf8"),
		useRealGit: () => {
			rmSync(join(bin, "git"));
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: checkout });
			git("init", "--quiet");
			return {
				commit: () => {
					git("add", "--all");
					git(
						...["-c", "user.name=Test", "-c", "user.email=test@example.com"],
						...["-c", "commit.gpgsign=false"],
						...["commit", "--quiet", "--no-verify", "--message=Change"],
					);
				},
			};
		},
		installFakePlaywright: () => {
			const webE2e = join(checkout, "apps", "web-e2e");
			const pwDir = join(webE2e, "node_modules", "@playwright", "test");
			mkdirSync(pwDir, { recursive: true });
			writeFileSync(join(webE2e, "package.json"), '{"name":"fake-web-e2e"}\n');
			writeFileSync(
				join(pwDir, "package.json"),
				'{"name":"@playwright/test","main":"index.cjs"}\n',
			);
			writeFileSync(join(pwDir, "index.cjs"), fakePlaywrightModule);
		},
		installFakeSignIn: () => {
			const clerk = join(root, "clerk.mjs");
			writeFileSync(clerk, fakeClerk);
			mkdirSync(join(checkout, "apps", "web-e2e"), { recursive: true });
			writeFileSync(
				join(checkout, "apps", "web-e2e", ".env"),
				"E2E_BASE_TEST_EMAIL=ada@example.com\nE2E_BASE_TEST_PASSWORD=hunter2\n",
			);
			return { NODE_OPTIONS: `--import=${clerk}`, CLERK_SECRET_KEY: "test" };
		},
		installRealPlaywright: () => {
			const webE2e = join(checkout, "apps", "web-e2e");
			mkdirSync(webE2e, { recursive: true });
			writeFileSync(join(webE2e, "package.json"), '{"name":"fake-web-e2e"}\n');
			symlinkSync(
				new URL("../../apps/web-e2e/node_modules", import.meta.url).pathname,
				join(webE2e, "node_modules"),
			);
		},
		verify: (
			args: string | string[],
			env: Record<string, string> = {},
		): Promise<{ status: number | null; stdout: string; stderr: string }> => {
			const argv = Array.isArray(args) ? args : [args];
			return new Promise((done, fail) => {
				const child = spawn("node", [script, ...argv], {
					cwd: checkout,
					env: {
						...process.env,
						PATH: `${bin}:${process.env.PATH}`,
						VERIFY_ROOT: checkout,
						VERIFY_HOME: home,
						FAKE_DOCKER_CALLS: calls,
						FAKE_MAKE_CALLS: makeCalls,
						...env,
					},
				});
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (chunk) => {
					stdout += chunk;
				});
				child.stderr.on("data", (chunk) => {
					stderr += chunk;
				});
				child.once("error", fail);
				child.once("close", (status) => done({ status, stdout, stderr }));
			});
		},
	};
}

export async function recordStack({
	checkout,
	stateFile,
}: Pick<Awaited<ReturnType<typeof fixture>>, "checkout" | "stateFile">) {
	mkdirSync(join(stateFile, ".."), { recursive: true });
	writeFileSync(
		stateFile,
		JSON.stringify({
			project: "wallpaperdb-test-verify",
			head: "abc1234567890",
			dirty: false,
			// The stand-in Git lists no files.
			inputs: await stackInputs(checkout, async () => ""),
			startedAt: "2026-01-01T00:00:00.000Z",
		}),
	);
}

export async function driveJourney(
	t: TestContext,
	f: Awaited<ReturnType<typeof fixture>>,
	journey: string,
	options?: string[],
	env?: Record<string, string>,
) {
	await recordStack(f);
	f.installFakePlaywright();
	await startReadyServer(t, f.ports[0]);
	return runJourney(f, journey, options, env);
}

export async function runJourney(
	f: Awaited<ReturnType<typeof fixture>>,
	journey: string,
	options: string[] = ["--anonymous"],
	env: Record<string, string> = {},
) {
	const file = join(f.root, "journey.mjs");
	writeFileSync(file, journey);
	const run = await f.verify(["drive", file, ...options], env);
	const runs = readdirSync(f.evidence);
	expect(runs).toHaveLength(1);
	const directory = join(f.evidence, runs[0]);
	const read = (name: string) => readFileSync(join(directory, name), "utf8");
	const files = readdirSync(directory);
	const result = JSON.parse(read("result.json"));
	const last = result.status === "passed" ? "final" : "failure";
	return {
		run,
		directory,
		files,
		log: read("steps.log"),
		result,
		snapshot: files.includes(`${last}.aria.yml`)
			? read(`${last}.aria.yml`)
			: "",
	};
}
