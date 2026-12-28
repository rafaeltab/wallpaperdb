import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, type TestContext, test, vi } from "vitest";
import { env as makeEnv } from "./lib/make-dry-run.ts";
import { commandTests } from "./test-tags.ts";

const makefile = join(import.meta.dirname, "..", "Makefile");
const vitest = join(import.meta.dirname, "node_modules", "vitest");

// The script calls this checkout's own `install` and `test-focused`, so a small
// Makefile with the real Vitest stands in for the repository's build.
const focusedArgs = /^FOCUSED_ARGS = .*$/m.exec(
	readFileSync(makefile, "utf8"),
)?.[0];
const fixtureMakefile = `${focusedArgs}
install: ; @ln -s ${dirname(vitest)} node_modules
test-focused: ; @node ${join(vitest, "vitest.mjs")} run $(FOCUSED_ARGS)
`;

function fixture(t: TestContext, testFile: string) {
	const home = mkdtempSync(join(tmpdir(), "test-repeat-fixture-"));
	t.onTestFinished(() => rmSync(home, { recursive: true, force: true }));
	const checkout = join(home, "checkout");
	const cache = join(home, "cache", "wallpaperdb");
	const state = join(home, "state");
	const logs = join(home, "logs");
	for (const directory of [checkout, state, logs]) mkdirSync(directory);
	const git = (...args: string[]) =>
		spawnSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).stdout;
	const write = (name: string, text: string) =>
		writeFileSync(join(checkout, name), text);
	const writeTest = (body: string) =>
		write(
			"a.test.js",
			`import { appendFileSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
const state = ${JSON.stringify(state)};
/** Appends to a file that outlives the run, and returns how often it did so. */
const visit = (name) => {
	appendFileSync(state + "/" + name, "x");
	return readFileSync(state + "/" + name, "utf8").length;
};
${body}`,
		);
	git("init", "-q", "-b", "main");
	write(".gitignore", "node_modules\nscripts\n");
	write("Makefile", fixtureMakefile);
	writeTest(testFile);
	git("add", "-A");
	git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
	symlinkSync(dirname(vitest), join(checkout, "node_modules"));
	symlinkSync(import.meta.dirname, join(checkout, "scripts"));

	const command = [
		"-f",
		makefile,
		"SHELL=/bin/sh",
		"test-repeat",
		"PACKAGE=scripts",
	];
	const options = () => ({
		cwd: checkout,
		env: {
			...makeEnv,
			...Object.fromEntries(
				Object.entries(process.env).filter(([key]) => key.startsWith("GIT_")),
			),
			RUNS: "",
			BASE: "",
			BURNERS: "",
			TMPDIR: logs,
			XDG_CACHE_HOME: join(home, "cache"),
		},
	});
	return {
		checkout,
		cache,
		git,
		write,
		writeTest,
		visits: (name: string) => {
			const file = join(state, name);
			return existsSync(file) ? readFileSync(file, "utf8").length : 0;
		},
		baseCheckouts: () => (existsSync(cache) ? readdirSync(cache) : []),
		repeat: (...args: string[]) =>
			spawnSync("make", [...command, ...args], {
				...options(),
				encoding: "utf8",
			}),
		start: (...args: string[]) => {
			const make = spawn("make", [...command, ...args], {
				...options(),
				detached: true,
			});
			t.onTestFinished(() => {
				if (make.pid && isAlive(-make.pid)) process.kill(-make.pid, "SIGTERM");
			});
			return make;
		},
	};
}

/** What a user could lose: branch, commits, index, uncommitted files, stashes and worktrees. */
function userState(f: ReturnType<typeof fixture>) {
	return [
		f.git("symbolic-ref", "HEAD"),
		f.git("for-each-ref"),
		f.git("diff", "--cached"),
		f.git("diff"),
		f.git("status", "--porcelain"),
		f.git("stash", "list"),
		f.git("worktree", "list"),
		f.git("config", "--local", "--list"),
	];
}

function addUserState(f: ReturnType<typeof fixture>) {
	f.write("stashed.txt", "stashed\n");
	f.git(
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"stash",
		"push",
		"-uqm",
		"mine",
	);
	f.write("staged.txt", "staged\n");
	f.git("add", "staged.txt");
	f.write("untracked.txt", "untracked\n");
}

const isAlive = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch {
		return false;
	}
};

const burnerIds = (stdout: string) =>
	/^Burning CPU in processes ([\d,]+)$/m
		.exec(stdout)?.[1]
		.split(",")
		.map(Number) ?? [];

const failsEveryOtherRun = `test("flips", () => { expect(visit("flips") % 2).toBe(0); });`;

describe("make test-repeat", commandTests, () => {
	test("passes when the test never fails", (t) => {
		const f = fixture(t, `test("steady", () => { visit("steady"); });`);

		const result = f.repeat("ARGS=a.test.js", "RUNS=3");

		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain("current: 0 of 3 runs failed");
		expect(result.stdout).toContain("PASSED");
		expect(f.visits("steady")).toBe(3);
	});

	test("counts and groups the failures of a flaky test", (t) => {
		const f = fixture(t, failsEveryOtherRun);

		const result = f.repeat("ARGS=a.test.js", "RUNS=4");

		expect(result.status).not.toBe(0);
		expect(result.stdout).toContain("current: 2 of 4 runs failed (50.0%");
		expect(result.stdout).toContain(
			"2x flips\n     AssertionError: expected 1 to be +0",
		);
		expect(result.stdout).toContain("FAILED");
	});

	test("shows what a failed run logged", (t) => {
		const f = fixture(
			t,
			`test("logs", () => { console.log("cl" + "ue"); throw new Error("no"); });`,
		);
		f.write("vitest.config.js", "export default { test: { silent: true } };");

		const result = f.repeat("ARGS=a.test.js", "RUNS=1");

		const log = /^ +(\/.*\.log)$/m.exec(result.stdout)?.[1];
		expect(readFileSync(String(log), "utf8")).toContain("clue");
	});

	test.for([
		[
			`costs $5 or \${HOME} $(id) $$ \`id\`  "net"`,
			`a.test.js -t "costs \\$5 or \\$\\{HOME\\} \\$\\(id\\) \\$\\$ \`id\`  \\"net\\""`,
		],
		[
			`isn't apps/scripts/a.test.ts`,
			`a.test.js -t "isn't apps/scripts/a.test.ts"`,
		],
		["named", `a.test.js -t "^suite > named$"`],
		["reads b.test.ts", "a.test.js -t=b.test.ts"],
		["saves", "-t=saves apps/scripts/a.test.js"],
	])("selects the test named %s", ([name, args], t) => {
		const f = fixture(
			t,
			`import { describe } from "vitest";
describe("suite", () => {
	test(${JSON.stringify(name)}, () => { visit("named"); });
	test("other b.test.js", () => { visit("other"); });
});`,
		);

		const result = f.repeat(`ARGS=${args}`, "RUNS=1");

		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect([f.visits("named"), f.visits("other")]).toEqual([1, 0]);
	});

	test.for<[string, string, string, RegExp]>([
		["zero tests", "", "a.test.js", /no selected test ran/],
		[
			"a skipped test",
			`test.skip("a", () => {}); test("b", () => {});`,
			"a.test.js",
			/selected but skipped: a/,
		],
		[
			"a test that skips itself",
			`test("a", (t) => { t.skip(); });`,
			"a.test.js",
			/selected but skipped: a/,
		],
		[
			"a typo in the test name",
			`test("steady", () => {});`,
			"a.test.js -t staedy",
			/no selected test ran/,
		],
		[
			"a typo in the file name",
			`test("steady", () => {});`,
			"b.test.js",
			/no selected test ran/,
		],
		[
			"a runner that crashes before its report",
			`test("a", () => { process.kill(process.ppid, "SIGKILL"); });`,
			"a.test.js",
			/without a report/,
		],
		[
			"a file that does not load",
			`throw new Error("broken import");`,
			"a.test.js",
			/no selected test ran/,
		],
		[
			"an error outside the test",
			`test("a", () => { Promise.reject(new Error("late")); });`,
			"a.test.js",
			/every test passed, but the runner exited with/,
		],
	])("reports %s as INVALID", ([, body, args, reason], t) => {
		const f = fixture(t, body);

		const result = f.repeat(`ARGS=${args}`, "RUNS=2");

		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/INVALID: current run 1: /);
		expect(result.stderr).toMatch(reason);
		expect(result.stdout).not.toMatch(/PASSED|PROVEN/);
	});

	test("is INVALID when a later run stops testing anything", (t) => {
		const f = fixture(
			t,
			`test("a", (t) => { if (visit("a") === 2) t.skip(); });`,
		);

		const result = f.repeat("ARGS=a.test.js", "RUNS=3");

		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("INVALID: current run 2");
		expect(result.stdout).not.toContain("PASSED");
	});

	test.for([
		["no RUNS", "test-repeat requires RUNS", "ARGS=a.test.js"],
		["zero RUNS", "RUNS must be at least 1", "RUNS=0"],
		["RUNS that is not a number", "test-repeat requires RUNS", "RUNS=ten"],
		[
			"an unknown BASE",
			"BASE=missing is not a commit",
			"RUNS=1",
			"BASE=missing",
		],
		["an unclosed quote", "Unclosed quote", `ARGS=a.test.js -t "a`, "RUNS=1"],
	])("rejects %s before running a test", ([, reason, ...args], t) => {
		const f = fixture(t, `test("a", () => { visit("a"); });`);

		const result = f.repeat(...args);

		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain(`INVALID: ${reason}`);
		expect(f.visits("a")).toBe(0);
	});
});

describe("make test-repeat with BASE", commandTests, () => {
	test("proves an uncommitted fix by alternating with the base", (t) => {
		const f = fixture(
			t,
			`test("order", () => { visit("base"); expect(visit("order")).toBe(0); });`,
		);
		// Passes only when it always runs right after the base's run.
		f.writeTest(
			`test("order", () => { expect(visit("order")).toBe(visit("current") * 2); });`,
		);

		const result = f.repeat("ARGS=a.test.js", "RUNS=10", "BASE=HEAD");

		// The lower bound of 10 in 10 is 0.7225: ln(0.005) / ln(1 - 0.7225) = 4.1.
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain("base: 10 of 10 runs failed");
		expect(result.stdout).toContain("current: 0 of 10 runs failed");
		expect(result.stdout).toMatch(/^PROVEN: 10 clean runs;.* asks for 5$/m);
		expect(f.baseCheckouts()).toEqual([]);
	});

	test("is INVALID when the fix renames the test and only a sibling still matches", (t) => {
		const f = fixture(
			t,
			`test("saves", () => { throw new Error("no"); }); test("saves twice", () => {});`,
		);
		f.writeTest(`test("stores", () => {}); test("saves twice", () => {});`);

		const result = f.repeat("ARGS=a.test.js -t saves", "RUNS=10", "BASE=HEAD");

		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain(
			"INVALID: current run 1 ran other tests than the first run",
		);
		expect(result.stdout).not.toContain("PROVEN");
	});

	test("does not call a fix proven when the base never failed", (t) => {
		const f = fixture(t, `test("steady", () => {});`);

		const result = f.repeat("ARGS=a.test.js", "RUNS=2", "BASE=main");

		expect(result.status).not.toBe(0);
		expect(result.stdout).toContain("NOT PROVEN: the base never failed");
	});

	test("leaves the user's Git state alone, even with Git variables set", (t) => {
		const f = fixture(t, failsEveryOtherRun);
		addUserState(f);
		f.writeTest(`test("flips", () => {});`);
		const before = userState(f);
		vi.stubEnv("GIT_DIR", join(f.checkout, ".git"));
		vi.stubEnv("GIT_WORK_TREE", f.checkout);
		vi.stubEnv("GIT_INDEX_FILE", join(f.checkout, ".git", "index"));
		t.onTestFinished(() => {
			vi.unstubAllEnvs();
		});

		const result = f.repeat("ARGS=a.test.js", "RUNS=2", "BASE=HEAD");

		vi.unstubAllEnvs();
		expect(result.stdout).toContain("base: 1 of 2 runs failed");
		expect(userState(f)).toEqual(before);
		expect(before.join("")).toContain("mine");
	});

	test("removes the base checkout when a run is INVALID", (t) => {
		const f = fixture(t, `test.skip("a", () => {});`);

		const result = f.repeat("ARGS=a.test.js", "RUNS=1", "BASE=HEAD");

		expect(result.stderr).toContain("INVALID: base run 1");
		expect(f.baseCheckouts()).toEqual([]);
	});

	test("is INVALID and removes the base checkout when its install fails", (t) => {
		const f = fixture(t, `test("a", () => { visit("a"); });`);
		f.write("Makefile", "install: ; @exit 3\n");
		f.git("add", "-A");
		f.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "bad");
		f.write("Makefile", fixtureMakefile);

		const result = f.repeat("ARGS=a.test.js", "RUNS=1", "BASE=HEAD");

		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("INVALID: Preparing BASE failed");
		expect(f.visits("a")).toBe(0);
		expect(f.baseCheckouts()).toEqual([]);
	});
});

describe("make test-repeat processes", commandTests, () => {
	test("stops its burners when it finishes", (t) => {
		const f = fixture(t, `test("a", () => {});`);

		const result = f.repeat("ARGS=a.test.js", "RUNS=1", "BURNERS=2");

		expect(result.status, result.stdout + result.stderr).toBe(0);
		const burners = burnerIds(result.stdout);
		expect(burners).toHaveLength(2);
		expect(burners.filter(isAlive)).toEqual([]);
	});

	// A terminal signals its whole foreground process group; a supervisor may signal only Make.
	test.for([
		["SIGINT", "every process", -1],
		["SIGHUP", "every process", -1],
		["SIGTERM", "every process", -1],
		["SIGTERM", "only Make", 1],
	] as const)(
		"cleans up only what it started when %s reaches %s",
		async ([signal, , target], t) => {
			const f = fixture(
				t,
				`import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
test("hangs", async () => {
	const child = spawn("sleep", ["600"]);
	const detached = spawn("sleep", ["600"], { detached: true });
	writeFileSync("pids", [process.pid, child.pid, detached.pid].join(" "));
	visit("started");
	await new Promise(() => {});
}, 600_000);`,
			);
			addUserState(f);
			const before = userState(f);
			const bystander = spawn("sleep", ["600"]);
			t.onTestFinished(() => {
				bystander.kill();
			});
			const make = f.start(
				"ARGS=a.test.js",
				"RUNS=5",
				"BASE=HEAD",
				"BURNERS=1",
			);
			let stdout = "";
			make.stdout.on("data", (chunk) => {
				stdout += chunk;
			});
			const closed = new Promise((resolve) => make.on("close", resolve));
			await vi.waitFor(() => expect(f.visits("started")).toBe(1), 60_000);
			const [checkout] = f.baseCheckouts();
			const running = readFileSync(
				join(f.cache, checkout, "pids"),
				"utf8",
			).split(" ");
			const started = [...running.map(Number), ...burnerIds(stdout)];
			expect(started.filter(isAlive)).toHaveLength(4);

			process.kill(target * Number(make.pid), signal);
			await closed;

			await vi.waitFor(() => expect(f.baseCheckouts()).toEqual([]), 30_000);
			await vi.waitFor(() => expect(started.filter(isAlive)).toEqual([]));
			expect(isAlive(Number(bystander.pid))).toBe(true);
			expect(userState(f)).toEqual(before);
			expect(stdout).not.toMatch(/PASSED|PROVEN/);
		},
	);

	test("stops a command that ignores the interrupt", async (t) => {
		const f = fixture(t, "");
		f.write(
			"Makefile",
			`test-focused: ; @trap '' TERM; echo $$$$ > pid; while :; do sleep 1; done\n`,
		);
		const make = f.start("ARGS=a.test.js", "RUNS=1");
		const closed = new Promise((resolve) => make.on("close", resolve));
		const pidFile = join(f.checkout, "pid");
		await vi.waitFor(
			() => expect(readFileSync(pidFile, "utf8")).toMatch(/\d+\n/),
			10_000,
		);
		const pid = Number(readFileSync(pidFile, "utf8"));
		expect(isAlive(pid)).toBe(true);

		process.kill(-Number(make.pid), "SIGINT");
		await closed;

		await vi.waitFor(() => expect(isAlive(pid)).toBe(false), 10_000);
	}, 40_000);
});
