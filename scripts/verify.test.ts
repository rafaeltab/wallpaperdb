import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, type TestContext, test } from "vitest";
import { commandTests } from "./test-tags.ts";

const script = new URL("./verify.ts", import.meta.url).pathname;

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
if (args[0] === "rev-parse") process.stdout.write((process.env.FAKE_GIT_HEAD || "abc1234567890") + "\\n");
if (args[0] === "status") process.stdout.write(process.env.FAKE_GIT_STATUS || "");
`;

const fakeMake = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
appendFileSync(process.env.FAKE_MAKE_CALLS, process.argv.slice(2).join(" ") + "\\n");
`;

const fakePlaywrightModule = `
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
module.exports = {
	expect: (value) => ({ toBe: (expected) => { if (value !== expected) throw new Error("Expected " + expected + " got " + value); } }),
	chromium: {
		async launch() {
			return {
				async newContext(options) {
					const videoDir = options && options.recordVideo && options.recordVideo.dir;
					const contextHandlers = {};
					return {
						on(event, fn) { contextHandlers[event] = fn; },
						emit(event, payload) { contextHandlers[event](payload); },
						tracing: {
							async start() {},
							async stop({ path }) { writeFileSync(path, "trace"); },
						},
						async newPage() {
							const handlers = {};
							return {
								on(event, fn) { handlers[event] = fn; },
								emit(event, payload) { if (handlers[event]) handlers[event](payload); },
								url() { return "http://localhost/web/upload"; },
								async screenshot({ path }) { writeFileSync(path, "png"); },
								locator() { return { async ariaSnapshot() { return "- document: ok\\n"; } }; },
							};
						},
						async close() {
							if (videoDir) writeFileSync(join(videoDir, "raw.webm"), "webm");
						},
					};
				},
				async close() {},
			};
		},
	},
};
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

async function startReadyServer(t: TestContext, port: number) {
	const server = createHttpServer((_req, res) => {
		res.statusCode = 200;
		res.end("ok");
	});
	await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
	t.onTestFinished(
		() => new Promise<void>((done) => server.close(() => done())),
	);
}

async function fixture(t: TestContext) {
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
		checkout,
		ports,
		authorize,
		stateFile: join(project, "state.json"),
		evidence: join(project, "evidence"),
		calls: () => readFileSync(calls, "utf8"),
		makeCalls: () => readFileSync(makeCalls, "utf8"),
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

function recordStack(stateFile: string, head = "abc1234567890") {
	mkdirSync(join(stateFile, ".."), { recursive: true });
	writeFileSync(
		stateFile,
		JSON.stringify({
			project: "wallpaperdb-test-verify",
			head,
			dirty: false,
			startedAt: "2026-01-01T00:00:00.000Z",
		}),
	);
}

describe("verification stack ownership", commandTests, () => {
	test("unknown command prints usage and exits 2", async (t) => {
		const f = await fixture(t);

		const result = await f.verify("bogus");

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("Usage: node scripts/verify.ts");
	});

	test("corrupt state file is rejected", async (t) => {
		const f = await fixture(t);
		mkdirSync(join(f.stateFile, ".."), { recursive: true });
		writeFileSync(f.stateFile, JSON.stringify({ project: "wrong" }));

		const result = await f.verify("stop");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Unrecognized verification state");
	});

	test("stop refuses and touches no containers when this skill started no stack", async (t) => {
		const f = await fixture(t);

		const result = await f.verify("stop");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("No verification stack recorded");
		expect(f.calls()).toBe("");
	});

	test("stop removes only the verification project and keeps the evidence", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);
		mkdirSync(f.evidence, { recursive: true });
		writeFileSync(join(f.evidence, "journey.webm"), "video");

		const result = await f.verify("stop");

		expect(result.status, result.stderr).toBe(0);
		expect(f.calls()).toBe(
			[
				"compose -p wallpaperdb-test-verify -f infra/docker-compose.apps.yml down --volumes --remove-orphans --rmi local",
				"compose -p wallpaperdb-test-verify -f infra/docker-compose.yml down --volumes --remove-orphans",
				"",
			].join("\n"),
		);
		expect(existsSync(f.stateFile)).toBe(false);
		expect(readFileSync(join(f.evidence, "journey.webm"), "utf8")).toBe(
			"video",
		);
	});

	test("stop keeps the state file when cleanup fails so retries can finish", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);

		const result = await f.verify("stop", {
			FAKE_DOCKER_FAIL: "docker-compose.apps",
		});

		expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			"Cleanup of wallpaperdb-test-verify incomplete",
		);
		expect(existsSync(f.stateFile)).toBe(true);
	});

	test("start refuses a project whose resources it did not create", async (t) => {
		const f = await fixture(t);

		const result = await f.verify("start", {
			FAKE_DOCKER_RESOURCES: "c0ffee\n",
		});

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("were not started by this skill");
		expect(existsSync(f.stateFile)).toBe(false);
		expect(f.calls()).not.toMatch(/ up | build|down/);
	});

	test("start refuses while another stack holds a worktree port", async (t) => {
		const f = await fixture(t);
		const holder = createServer();
		await new Promise<void>((done) =>
			holder.listen(f.ports[0], "0.0.0.0", done),
		);
		t.onTestFinished(() => {
			holder.close();
		});

		const result = await f.verify("start");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`INGRESS_PORT=${f.ports[0]} is in use`);
		expect(existsSync(f.stateFile)).toBe(false);
	});

	test("start refuses to start a second stack over a recorded one", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);

		const result = await f.verify("start");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("already recorded");
		expect(f.calls()).toBe("");
	});

	test("start refuses when Asset would reject sign-ins from this ingress", async (t) => {
		const f = await fixture(t);
		f.authorize(["http://localhost:8000"]);

		const result = await f.verify("start");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			`doesn't authorize this worktree's ingress, http://localhost:${f.ports[0]}`,
		);
		expect(result.stderr).toContain(
			`make run PACKAGE=asset SCRIPT=dev:configure ARGS="--authorized-origin http://localhost:${f.ports[0]}"`,
		);
		expect(existsSync(f.stateFile)).toBe(false);
		expect(f.calls()).not.toMatch(/ up | build|down/);
	});

	test("start builds, launches infra and apps, records state, and prints READY", async (t) => {
		const f = await fixture(t);
		const pidFile = join(f.root, "ready.pid");
		t.onTestFinished(() => {
			if (existsSync(pidFile)) {
				const pid = Number(readFileSync(pidFile, "utf8").trim());
				try {
					process.kill(pid);
				} catch {}
			}
		});

		const result = await f.verify("start", {
			FAKE_DOCKER_START_READY_PORT: String(f.ports[0]),
			FAKE_DOCKER_READY_PID_FILE: pidFile,
			FAKE_GIT_STATUS: " M README.md\n",
		});

		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain(
			`READY http://localhost:${f.ports[0]}/web/`,
		);
		expect(f.makeCalls()).toContain("run PACKAGE=asset SCRIPT=dev:configure");
		expect(f.calls()).toContain(
			"compose -p wallpaperdb-test-verify -f infra/docker-compose.apps.yml build",
		);
		expect(f.calls()).toContain(
			"compose -p wallpaperdb-test-verify -f infra/docker-compose.apps.yml up -d --no-build",
		);
		const state = JSON.parse(readFileSync(f.stateFile, "utf8"));
		expect(state.head).toBe("abc1234567890");
		expect(state.dirty).toBe(true);
	});

	test("doctor reports HEALTHY when state, ingress owner, and readiness pass", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile, "abc1234567890");
		await startReadyServer(t, f.ports[0]);

		const result = await f.verify("doctor", {
			FAKE_DOCKER_INGRESS_OWNER: "wallpaperdb-test-verify-caddy-1\n",
		});

		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("HEALTHY");
	});

	test("doctor fails when no stack is recorded", async (t) => {
		const f = await fixture(t);

		const result = await f.verify("doctor");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("No verification stack recorded");
	});

	test("doctor reports HEAD drift, missing ingress owner, and readiness failure", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile, "oldhead123456");

		const result = await f.verify("doctor", { FAKE_GIT_HEAD: "newhead654321" });

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("HEAD moved since start");
		expect(result.stderr).toContain(
			`Port ${f.ports[0]} is not published by wallpaperdb-test-verify`,
		);
	});

	test("drive validates journey argument and recorded state", async (t) => {
		const f = await fixture(t);

		const missingArg = await f.verify("drive");
		expect(missingArg.status).toBe(1);
		expect(missingArg.stderr).toContain("Usage: make verify-drive");

		const missingStack = await f.verify(["drive", "journey.ts"]);
		expect(missingStack.status).toBe(1);
		expect(missingStack.stderr).toContain("No verification stack recorded");
	});

	test("drive refuses a stack built from another commit", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile, "oldhead123456");
		await startReadyServer(t, f.ports[0]);

		const result = await f.verify(["drive", "journey.ts", "--anonymous"], {
			FAKE_GIT_HEAD: "newhead654321",
		});

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("HEAD moved since start");
		expect(existsSync(f.evidence)).toBe(false);
	});

	test("drive logs failed requests without the private parts of any text or URL", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);
		f.installFakePlaywright();
		await startReadyServer(t, f.ports[0]);
		const journeyFile = join(f.root, "requests.mjs");
		writeFileSync(
			journeyFile,
			`const request = (method, url, errorText) => ({
				method: () => method, url: () => url, failure: () => ({ errorText }),
			});
			const response = (status, method, url) => ({
				status: () => status, url: () => url, request: () => request(method, url),
			});
			export default async ({ page, context, step }) => {
				context.emit("requestfailed", request("PUT", "https://ada:pw@storage.example/upload?signature=private-query#private-fragment", "net::ERR_FAILED"));
				context.emit("response", response(404, "GET", "http://localhost/user/erasure-status/private-receipt?page=1"));
				context.emit("response", response(399, "GET", "http://localhost/redirected"));
				page.emit("console", { type: () => "error", text: () => "Rejected ada@example.com at https://api.example/me?token=private-query" });
				page.emit("pageerror", new Error("No ada@example.com"));
				await step("fail", async () => { throw new Error("Expected ada@example.com\\nat https://api.example/me?token=private-query"); });
			};\n`,
		);

		const result = await f.verify(["drive", journeyFile, "--anonymous"]);

		expect(result.status).toBe(1);
		const dir = join(f.evidence, readdirSync(f.evidence)[0]);
		const log = readFileSync(join(dir, "steps.log"), "utf8");
		expect(log).toContain(
			"request failed PUT https://storage.example/upload net::ERR_FAILED\n",
		);
		expect(log).toContain(
			"response 404 GET http://localhost/user/erasure-status/<redacted>\n",
		);
		expect(log).not.toContain("redirected");
		expect(log).toContain(
			"console.error Rejected <email> at https://api.example/me\n",
		);
		const evidence =
			log + result.stdout + readFileSync(join(dir, "result.json"), "utf8");
		expect(evidence).toContain("Expected <email>");
		expect(evidence).not.toMatch(/ada|private-/);
	});

	test("drive --anonymous runs a passing journey and records evidence", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);
		f.installFakePlaywright();
		await startReadyServer(t, f.ports[0]);
		const journeyFile = join(f.root, "pass.mjs");
		writeFileSync(
			journeyFile,
			`export default async ({ page, step, capture }) => {
				page.emit("console", { type: () => "error", text: () => "boom" });
				page.emit("pageerror", new Error("page boom"));
				await step("open page", async () => {});
				await capture("opened");
			};\n`,
		);

		const result = await f.verify(["drive", journeyFile, "--anonymous"]);

		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("PASSED evidence:");
		const runs = readdirSync(f.evidence);
		expect(runs).toHaveLength(1);
		const dir = join(f.evidence, runs[0]);
		expect(existsSync(join(dir, "journey.webm"))).toBe(true);
		expect(existsSync(join(dir, "opened.png"))).toBe(true);
		expect(existsSync(join(dir, "opened.aria.yml"))).toBe(true);
		expect(existsSync(join(dir, "final.png"))).toBe(true);
		expect(existsSync(join(dir, "trace.zip"))).toBe(true);
		const log = readFileSync(join(dir, "steps.log"), "utf8");
		expect(log).toContain("console.error boom");
		expect(log).toContain("pageerror page boom");
		const summary = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
		expect(summary.status).toBe("passed");
		expect(summary.anonymous).toBe(true);
	});

	test("drive --anonymous captures failure evidence and exits 1 when a journey throws", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);
		f.installFakePlaywright();
		await startReadyServer(t, f.ports[0]);
		const journeyFile = join(f.root, "fail.mjs");
		writeFileSync(
			journeyFile,
			`export default async ({ step }) => {
				await step("explode", async () => { throw new Error("assertion failed"); });
			};\n`,
		);

		const result = await f.verify(["drive", journeyFile, "--anonymous"]);

		expect(result.status).toBe(1);
		expect(result.stdout).toContain("FAILED evidence:");
		const runs = readdirSync(f.evidence);
		expect(runs).toHaveLength(1);
		const dir = join(f.evidence, runs[0]);
		expect(existsSync(join(dir, "failure.png"))).toBe(true);
		expect(existsSync(join(dir, "journey.webm"))).toBe(true);
		const summary = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
		expect(summary.status).toBe("failed");
		expect(summary.error).toContain("assertion failed");
	});
});
