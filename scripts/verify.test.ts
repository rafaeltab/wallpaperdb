import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
	fixture,
	recordStack,
	startReadyServer,
} from "./test-fixtures/verify-stack.ts";
import { commandTests } from "./test-tags.ts";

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
			FAKE_GIT_STATUS: " M apps/web/index.html\n",
			FAKE_GIT_DIFF: "edited",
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
		const doctor = await f.verify("doctor", {
			FAKE_DOCKER_INGRESS_OWNER: "wallpaperdb-test-verify-caddy-1\n",
			FAKE_GIT_DIFF: "edited",
		});
		expect(doctor.stdout, doctor.stderr).toContain("HEALTHY");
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

	test("drive and doctor refuse code that changed since start", async (t) => {
		const f = await fixture(t);
		recordStack(f.stateFile);
		await startReadyServer(t, f.ports[0]);
		writeFileSync(join(f.checkout, "new.ts"), "added");

		const refusals = [
			await f.verify(["drive", "journey.ts"], { FAKE_GIT_DIFF: "edited" }),
			await f.verify(["drive", "journey.ts"], {
				FAKE_GIT_UNTRACKED: "new.ts,",
			}),
			await f.verify("doctor", { FAKE_GIT_DIFF: "edited" }),
		];

		for (const { status, stderr } of refusals) {
			expect(status).toBe(1);
			expect(stderr).toContain("Code changed since start");
		}
		expect(existsSync(f.evidence)).toBe(false);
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
});
