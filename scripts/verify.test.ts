import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, type TestContext, test } from "vitest";
import { serviceCompositionTests } from "./test-tags.ts";

// A stand-in docker CLI: it logs every call and reports resources on request.
const fakeDocker = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DOCKER_CALLS, args.join(" ") + "\\n");
if (args.includes("-q")) process.stdout.write(process.env.FAKE_DOCKER_RESOURCES || "");
`;

async function freePorts(count: number) {
	const servers: Server[] = [];
	const ports: number[] = [];
	for (let index = 0; index < count; index += 1) {
		const server = createServer();
		await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
		const address = server.address();
		if (typeof address === "object" && address) ports.push(address.port);
		servers.push(server);
	}
	await Promise.all(
		servers.map((server) => new Promise((done) => server.close(done))),
	);
	return ports;
}

async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "verify-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "checkout");
	const bin = join(root, "bin");
	const home = join(root, "home");
	for (const directory of [join(checkout, "scripts", "lib"), bin, home])
		mkdirSync(directory, { recursive: true });
	for (const file of ["verify.ts", "lib/errors.ts"])
		copyFileSync(
			new URL(`./${file}`, import.meta.url),
			join(checkout, "scripts", file),
		);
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
	const calls = join(root, "calls");
	writeFileSync(calls, "");
	const project = join(home, "wallpaperdb-test-verify");
	return {
		ports,
		stateFile: join(project, "state.json"),
		evidence: join(project, "evidence"),
		calls: () => readFileSync(calls, "utf8"),
		verify: (command: string, env: Record<string, string> = {}) =>
			spawnSync("node", [join(checkout, "scripts", "verify.ts"), command], {
				cwd: checkout,
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					VERIFY_HOME: home,
					FAKE_DOCKER_CALLS: calls,
					...env,
				},
			}),
	};
}

function recordStack(stateFile: string) {
	mkdirSync(join(stateFile, ".."), { recursive: true });
	writeFileSync(
		stateFile,
		JSON.stringify({
			project: "wallpaperdb-test-verify",
			head: "abc",
			dirty: false,
			startedAt: "2026-01-01T00:00:00.000Z",
		}),
	);
}

describe("verification stack ownership", serviceCompositionTests, () => {
	test("stop refuses and touches no containers when this skill started no stack", async (t) => {
		const f = await fixture(t);

		const result = f.verify("stop");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("No verification stack recorded");
		expect(f.calls()).toBe("");
	});

	test("stop removes only the verification project and keeps the evidence", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);
		mkdirSync(f.evidence, { recursive: true });
		writeFileSync(join(f.evidence, "journey.webm"), "video");

		const result = f.verify("stop");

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

	test("start refuses a project whose resources it did not create", async (t) => {
		const f = await fixture(t);

		const result = f.verify("start", { FAKE_DOCKER_RESOURCES: "c0ffee\n" });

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

		const result = await new Promise<{ status: number | null; stderr: string }>(
			(done) => setImmediate(() => done(f.verify("start"))),
		);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`INGRESS_PORT=${f.ports[0]} is in use`);
		expect(existsSync(f.stateFile)).toBe(false);
	});

	test("start refuses to start a second stack over a recorded one", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);

		const result = f.verify("start");

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("already recorded");
		expect(f.calls()).toBe("");
	});
});
