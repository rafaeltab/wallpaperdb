import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { describe, expect, test, type TestContext } from "vitest";
import {
	fixture,
	recordStack,
	startReadyServer,
} from "./test-fixtures/verify-stack.ts";
import { commandTests } from "./test-tags.ts";

// Started with an uncommitted edit, which its images contain.
async function startedStack(t: TestContext) {
	const f = await fixture(t);
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(f.checkout, path)), { recursive: true });
		writeFileSync(join(f.checkout, path), text);
	};
	write(
		".gitignore",
		".env\n.authority.json\n.generated.conf\n.hdr-toolchain\n.worktree\n",
	);
	write("apps/web/.env", "KEY=start");
	write("infra/nats/.generated.conf", "start");
	write("apps/web/index.html", "committed");
	const { commit } = f.useRealGit();
	commit();
	write("apps/web/index.html", "edited before start");
	const pidFile = join(f.root, "ready.pid");
	t.onTestFinished(() => {
		process.kill(Number(readFileSync(pidFile, "utf8")));
	});
	const started = await f.verify("start", {
		FAKE_DOCKER_START_READY_PORT: String(f.ports[0]),
		FAKE_DOCKER_READY_PID_FILE: pidFile,
	});
	expect(started.status, started.stderr).toBe(0);
	const doctor = async () =>
		(
			await f.verify("doctor", {
				FAKE_DOCKER_INGRESS_OWNER: "wallpaperdb-test-verify-caddy-1\n",
			})
		).stderr;
	return { f, doctor, write, commit };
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
		await recordStack(f);
		mkdirSync(f.evidence, { recursive: true });
		writeFileSync(join(f.evidence, "journey.webm"), "video");
		const oldSession = join(f.evidence, "../auth.json");
		writeFileSync(oldSession, "left by an older version");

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
		expect(existsSync(oldSession)).toBe(false);
		expect(readFileSync(join(f.evidence, "journey.webm"), "utf8")).toBe(
			"video",
		);
	});

	test("stop keeps the state file when cleanup fails so retries can finish", async (t) => {
		const f = await fixture(t);
		await recordStack(f);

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
		await recordStack(f);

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
		await recordStack(f);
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

	test("doctor reports missing ingress owner, and readiness failure", async (t) => {
		const f = await fixture(t);
		await recordStack(f);

		const result = await f.verify("doctor");

		expect(result.status).toBe(1);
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

	test("a running stack accepts changes that its apps don't use", async (t) => {
		const { doctor, write, commit } = await startedStack(t);

		for (const path of [
			".agents/skills/drive.ts",
			"notes.txt",
			"apps/.DS_Store",
			"apps/web/test/fixtures/page.json",
			"docs/guide.md",
			"apps/web/README.md",
			"apps/web/test/page.ts",
			"apps/web/src/page.test.tsx",
			"apps/web-e2e/.env",
			"apps/factory/src/index.ts",
			"apps/tags/src/index.ts",
			"packages/factory-http/src/index.ts",
			"scripts/verify.ts",
		])
			write(path, "changed");

		expect(await doctor()).toBe("");
		commit();
		expect(await doctor()).toBe("");
	});

	test("checking a stack leaves files outside the apps and the Git database alone", async (t) => {
		const { f, doctor, write } = await startedStack(t);
		const objects = () =>
			readdirSync(join(f.checkout, ".git/objects"), { recursive: true }).sort();
		const before = objects();
		write("private/unreadable", "not ours");
		chmodSync(join(f.checkout, "private/unreadable"), 0);
		write("apps/web/new.ts", "untracked");

		expect(await doctor()).toContain("Code of the running apps changed");
		rmSync(join(f.checkout, "apps/web/new.ts"));

		expect(await doctor()).toBe("");
		expect(objects()).toEqual(before);
	});

	test.for([
		"apps/asset/.hdr-toolchain/bin/encoder",
		"apps/color-extractor/test/fixtures/prototype/picture.json",
		"apps/user/test/fixtures/person.json",
	])("a running stack goes stale when %s changes", async (path, t) => {
		const { f, doctor, write } = await startedStack(t);
		const stale = "Code of the running apps changed since start";

		write(path, "built again");
		expect(await doctor()).toContain(stale);
		rmSync(join(f.checkout, path));
		expect(await doctor()).toBe("");
	});

	test("a running stack goes stale when its apps' code changes", async (t) => {
		const { f, doctor, write, commit } = await startedStack(t);
		const stale = "Code of the running apps changed since start";

		write("apps/web/new.ts", "untracked");
		expect(await doctor()).toContain(stale);
		commit();
		expect(await doctor()).toContain(stale);
		rmSync(join(f.checkout, "apps/web/new.ts"));
		expect(await doctor()).toBe("");
		write("apps/web/index.html", "edited after start");
		expect(await doctor()).toContain(stale);
		rmSync(join(f.checkout, "apps/web"), { recursive: true });
		writeFileSync(join(f.checkout, "apps/web"), "a file now");
		expect(await doctor()).toContain(stale);
	});

	test.for([
		"apps/web/.env",
		"apps/asset/.authority.json",
		"infra/nats/.generated.conf",
	])("a running stack goes stale when %s changes", async (path, t) => {
		const { f, doctor, write } = await startedStack(t);

		write(path, "changed");

		const stale = "Configuration of the running apps changed since start";
		expect(await doctor()).toContain(stale);
		const drive = await f.verify(["drive", "journey.ts"]);
		expect(drive.status).toBe(1);
		expect(drive.stderr).toContain(stale);
		expect(existsSync(f.evidence)).toBe(false);
	});

	test("a running stack goes stale when a linked configuration file changes", async (t) => {
		const f = await fixture(t);
		writeFileSync(join(f.root, "shared.env"), "KEY=start");
		symlinkSync(
			join(f.root, "shared.env"),
			join(f.checkout, "apps/asset/.env"),
		);
		await recordStack(f);
		writeFileSync(join(f.root, "shared.env"), "KEY=changed");

		const result = await f.verify("doctor");

		expect(result.stderr).toContain("Configuration of the running apps");
	});

	test("a stack that an older version started must be restarted", async (t) => {
		const f = await fixture(t);
		await recordStack(f);
		const { inputs: _, ...state } = JSON.parse(
			readFileSync(f.stateFile, "utf8"),
		);
		writeFileSync(f.stateFile, JSON.stringify(state));

		const result = await f.verify(["drive", "journey.ts", "--anonymous"]);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("changed since start");
	});
});
