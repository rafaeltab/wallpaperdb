import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { redisFixture } from "../src/lib/mutation-fixture.ts";

const image = `redis:test@sha256:${"a".repeat(64)}`;
let directory: string;
let commandLog: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "mutation-fixture-"));
	commandLog = join(directory, "docker.jsonl");
	const redis = join(directory, "node_modules/ioredis");
	mkdirSync(redis, { recursive: true });
	writeFileSync(
		join(redis, "index.js"),
		`module.exports = class Redis {
			keys = new Set(['previous-mutation']);
			on() {}
			disconnect() {}
			async ping() { return 'PONG'; }
			async client() { return 'owned'; }
			async flushall() {
				this.keys.clear();
				return 'OK';
			}
			async dbsize() { return this.keys.size; }
		};`,
	);
	writeFileSync(
		join(directory, "docker"),
		`#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.TEST_MUTATION_DOCKER_LOG, JSON.stringify(args) + '\\n');
if (args[0] === 'inspect') console.log(JSON.stringify([
	{ Id: 'owned-fixture', NetworkSettings: { Ports: { '6379/tcp': [{ HostPort: '16379' }] } } },
]));
if (args[0] === 'start' && process.env.TEST_MUTATION_START_FAILURE === '1') {
	console.error('fake startup failed');
	process.exitCode = 1;
}
`,
		{ mode: 0o700 },
	);
	vi.stubEnv("PATH", `${directory}:${process.env.PATH}`);
	vi.stubEnv("TEST_MUTATION_DOCKER_LOG", commandLog);
	vi.stubEnv("MUTATION_REDIS_ISOLATED", "0");
	vi.stubEnv("MUTATION_REDIS_RESET_FAILURE", "0");
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

function commands(): string[][] {
	return readFileSync(commandLog, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

test("the reset endpoint resets the owned Redis fixture and signals a failed reset", async () => {
	const fixture = await redisFixture(
		directory,
		image,
		undefined,
		undefined,
		undefined,
	);
	try {
		expect(fixture.containerIds).toEqual(["owned-fixture"]);
		expect(fixture.env.WALLPAPERDB_MUTATION_REDIS_PORT).toBe("16379");
		const endpoint = fixture.env.WALLPAPERDB_MUTATION_RESET;
		expect((await fetch(endpoint)).status).toBe(404);
		expect((await fetch(endpoint, { method: "POST" })).status).toBe(200);
		expect(fixture.timings.resets).toBe(1);
		vi.stubEnv("MUTATION_REDIS_RESET_FAILURE", "1");
		const failed = await fetch(endpoint, { method: "POST" });
		expect(failed.status).toBe(503);
		expect(await failed.text()).toBe("Owned mutation fixture reset failed");
		expect(fixture.failureSignal.aborted).toBe(true);
		expect(fixture.failure?.message).toContain(
			"Requested reset-failure diagnostic",
		);
	} finally {
		await fixture.close();
	}
	expect(commands().at(-1)).toEqual([
		"rm",
		"--force",
		"--volumes",
		fixture.name,
	]);
});

test("startup failure cleans up only the fixture created by this invocation", async () => {
	vi.stubEnv("TEST_MUTATION_START_FAILURE", "1");
	await expect(
		redisFixture(directory, image, undefined, undefined, undefined),
	).rejects.toThrow("fake startup failed");
	const create = commands().find(([command]) => command === "create");
	const name = create?.[create.indexOf("--name") + 1];
	expect(name).toMatch(/^wallpaperdb-mutation-/);
	expect(commands().filter(([command]) => command === "rm")).toEqual([
		["rm", "--force", "--volumes", name],
	]);
});
