import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { boatFixture } from "./test-fixtures/boat-fixture.ts";
import { commandTests } from "./test-tags.ts";

/** The exit code for a sandbox that is gone or can't be reached. */
const sandboxFailure = 222;

const recorded = (f: ReturnType<typeof boatFixture>, file = "default") => {
	const path = join(f.checkout, ".boat", file);
	return existsSync(path) ? readFileSync(path, "utf8").trim() : undefined;
};

describe("boat sandbox lifecycle", commandTests, () => {
	test("run reports a stopped sandbox with its own exit code and runs nothing", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);
		f.expire("bx_fake1");

		const result = f.boat("run", { ARGS: "true" });

		expect(result.status).toBe(sandboxFailure);
		expect(result.stderr).toContain("bx_fake1 is stopped");
		expect(result.stderr).toContain("make boat-start");
		expect(result.stdout).toBe("");
	});

	test("run names the BOAT to start again when a named sandbox no longer exists", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start", { BOAT_NAME: "second" }).status).toBe(0);
		rmSync(join(f.root, "state", "live-bx_fake1"));

		const result = f.boat("run", { BOAT_NAME: "second", ARGS: "true" });

		expect(result.status).toBe(sandboxFailure);
		expect(result.stderr).toContain("make boat-start BOAT=second");
	});

	test("sync reports a stopped sandbox", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);
		f.expire("bx_fake1");

		const result = f.boat("sync");

		expect(result.status).toBe(sandboxFailure);
		expect(result.stderr).toContain("bx_fake1 is stopped");
	});

	test("run reports boat being unreachable with the sandbox exit code", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("run", { ARGS: "true", FAKE_BOAT_OFFLINE: "1" });

		expect(result.status).toBe(sandboxFailure);
		expect(result.stderr).toContain("could not reach the API");
	});

	test("run reports a sandbox that stops during the command", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("run", {
			ARGS: "true",
			FAKE_BOAT_EXEC_LOSES: "stopped",
		});

		expect(result.status).toBe(sandboxFailure);
		expect(result.stderr).toContain("bx_fake1 did not answer");
		expect(result.stderr).toContain("bx_fake1 is stopped");
	});

	test("run says the command may still run when only the connection is lost", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("run", {
			ARGS: "true",
			FAKE_BOAT_EXEC_LOSES: "running",
		});

		expect(result.status).toBe(sandboxFailure);
		expect(result.stderr).toContain("may still be running");
	});

	test.for(["SIGINT", "SIGTERM"] as const)(
		"%s during run ends its remote command and leaves another run alone",
		async (signal, t) => {
			const f = boatFixture(t);
			expect(f.boat("start").status).toBe(0);
			const release = join(f.root, "release");
			const other = f.boatInBackground("run", {
				ARGS: `echo started; until [ -e ${release} ]; do sleep 0.05; done; echo finished`,
			});
			await vi.waitFor(
				() => expect(other.output.stdout).toContain("started"),
				10_000,
			);
			const interrupted = f.boatInBackground("run", {
				ARGS: "echo pid=$$; sleep 300; echo survived",
			});
			await vi.waitFor(
				() => expect(interrupted.output.stdout).toMatch(/pid=\d+\n/),
				10_000,
			);
			const pid = Number(
				/pid=(\d+)/.exec(interrupted.output.stdout)?.[1] ?? Number.NaN,
			);

			interrupted.signalGroup(signal);

			expect(await interrupted.ended).toBe(signal === "SIGINT" ? 130 : 143);
			expect(() => process.kill(pid, 0)).toThrow("ESRCH");
			expect(interrupted.output.stdout).not.toContain("survived");
			writeFileSync(release, "");
			expect(await other.ended).toBe(0);
			expect(other.output.stdout).toBe("started\nfinished\n");
		},
	);

	test("run refuses a sandbox whose setup failed, and the next start reuses it", (t) => {
		const f = boatFixture(t);

		expect(f.boat("start", { FAKE_BOAT_BOOTSTRAP_STATUS: "7" }).status).toBe(7);

		const refused = f.boat("run", { ARGS: "true" });
		expect(refused.status).toBe(1);
		expect(refused.stderr).toContain("make boat-start");
		expect(f.boat("start").status).toBe(0);
		expect(f.calls().match(/^new /gm)).toHaveLength(1);
		expect(f.boat("run", { ARGS: "true" }).status).toBe(0);
	});

	test("a failed repeat of start withdraws the sandbox from run", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);

		expect(f.boat("start", { FAKE_BOAT_BOOTSTRAP_STATUS: "7" }).status).toBe(7);

		expect(f.boat("run", { ARGS: "true" }).status).toBe(1);
	});

	test("start reuses a sandbox recorded without a ready file", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);
		rmSync(join(f.checkout, ".boat", "default.ready"));

		const refused = f.boat("run", { ARGS: "true" });
		const restarted = f.boat("start");

		expect(refused.stderr).toContain("make boat-start");
		expect(restarted.status, restarted.stderr).toBe(0);
		expect(f.calls().match(/^new /gm)).toHaveLength(1);
		expect(f.boat("run", { ARGS: "true" }).status).toBe(0);
	});

	test("a new sandbox does not inherit the ready record of the one it replaces", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);
		f.expire("bx_fake1");
		expect(f.boat("start", { FAKE_BOAT_NEW: "fails" }).status).toBe(1);
		writeFileSync(join(f.root, "state", "live-bx_fake2"), "ready");

		const result = f.boat("run", { ARGS: "true" });

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("bx_fake2");
	});

	test("stop finds a sandbox whose creation was interrupted", async (t) => {
		const f = boatFixture(t);
		const start = f.boatInBackground("start", { FAKE_BOAT_NEW: "hangs" });
		await vi.waitFor(() => expect(recorded(f)).toBe("bx_fake1"), 10_000);

		start.signalGroup("SIGINT");

		expect(await start.ended).toBe(130);
		expect(start.output.stderr).toContain("make boat-stop");
		expect(f.boat("stop").status).toBe(0);
		expect(f.sandboxState("bx_fake1")).toBe("stopped");
		expect(recorded(f)).toBeUndefined();
	});

	test("start reuses a sandbox that is still starting", async (t) => {
		const f = boatFixture(t);
		const start = f.boatInBackground("start", { FAKE_BOAT_NEW: "hangs" });
		await vi.waitFor(() => expect(recorded(f)).toBe("bx_fake1"), 10_000);
		start.signalGroup("SIGINT");
		await start.ended;

		const result = f.boat("start");

		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain("Reusing bx_fake1");
		expect(f.calls().match(/^new /gm)).toHaveLength(1);
	});

	test("stop finds a sandbox that failed while starting", (t) => {
		const f = boatFixture(t);

		const start = f.boat("start", { FAKE_BOAT_NEW: "fails" });

		expect(start.status).toBe(1);
		expect(start.stderr).toContain("Your box could not start.");
		expect(recorded(f)).toBe("bx_fake1");
		expect(f.boat("stop").stdout).toContain("Stopped bx_fake1");
	});

	test("stop forgets that the sandbox was ready", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);
		expect(recorded(f, "default.ready")).toBe("bx_fake1");

		expect(f.boat("stop").status).toBe(0);

		expect(recorded(f, "default.ready")).toBeUndefined();
	});

	test("start logs the machine type it creates and the one it reuses", (t) => {
		const f = boatFixture(t);

		expect(f.boat("start", { BOAT_TYPE: "small" }).stdout).toContain(
			"Created bx_fake1 (small)",
		);
		expect(f.boat("start", { BOAT_TYPE: "large" }).stdout).toContain(
			"Reusing bx_fake1 (small)",
		);
	});

	test("start shows the account's limits when boat refuses a sandbox over one", (t) => {
		const f = boatFixture(t);

		const result = f.boat("start", { FAKE_BOAT_NEW: "rate-limited" });

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("The hour window is full.");
		expect(result.stderr).toContain("4 of 100 sandboxes active");
		expect(result.stderr).toContain("0 this hour");
		expect(result.stderr).toContain("start limit full");
		expect(recorded(f)).toBeUndefined();
	});

	test("a failed step shows its stdout and stderr without the user's secrets", (t) => {
		const f = boatFixture(t);
		writeFileSync(
			join(f.root, "config", "wallpaperdb", "secrets.env"),
			`CLERK_SECRET_KEY="sk_test_x"\nTURBO_TOKEN=turbo-token\n`,
		);

		const result = f.boat("start", {
			FAKE_BOAT_SSH: "fails",
			FAKE_BOAT_SSH_ERROR: "sk_test_x and turbo-token",
		});

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("from stdout [secret] and [secret]");
		expect(result.stderr).toContain("from stderr [secret] and [secret]");
		expect(result.stdout + result.stderr).not.toMatch(/sk_test_x|turbo-token/);
	});

	test("run gives up on a sandbox that does not answer over SSH", (t) => {
		const f = boatFixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("run", {
			ARGS: "true",
			FAKE_BOAT_SSH: "hangs",
			BOAT_SSH_TIMEOUT: "0.5",
		});

		expect(result.status).toBe(sandboxFailure);
		expect(result.stderr).toContain("boat ssh did not answer within 0.5s");
	});
});
