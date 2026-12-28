import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, type TestContext, test } from "vitest";
import { env as makeEnv } from "./lib/make-dry-run.ts";
import { commandTests } from "./test-tags.ts";

const script = new URL("./boat.ts", import.meta.url).pathname;
const makefile = new URL("../Makefile", import.meta.url).pathname;
const projectMise = new URL("./project-mise.sh", import.meta.url).pathname;

const projectConfig = `[env]
PROJECT_SETTING = "from mise.toml"
x = "echo from x"
_.path = ["{{ config_root }}/pinned"]
`;

// A stand-in boat CLI: `ssh` runs in a local directory that plays the sandbox home.
// `exec` runs boat-run commands there too, but only records what boat-start would install.
const fakeBoat = `#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const state = process.env.FAKE_BOAT_STATE;
const home = join(state, "home");
const [command, id, ...rest] = process.argv.slice(2);
appendFileSync(join(state, "calls"), [command, id, ...rest].join(" ") + "\\n");
const live = (sandbox) => join(state, "live-" + sandbox);
const snapshot = (sandbox) => join(state, "snapshot-" + sandbox);
const print = (value) => console.log(JSON.stringify(value));
if (command === "new") {
	const count = existsSync(join(state, "count")) ? Number(readFileSync(join(state, "count"), "utf8")) + 1 : 1;
	writeFileSync(join(state, "count"), String(count));
	writeFileSync(live("bx_fake" + count), "idle");
	if (!process.argv.includes("--no-snapshots")) writeFileSync(snapshot("bx_fake" + count), "");
	print({ event: "created", id: "bx_fake" + count });
	print({ event: "ready", id: "bx_fake" + count });
} else if (command === "info") {
	if (process.env.FAKE_BOAT_OFFLINE) {
		print({ error: "could not reach the API" });
		process.exit(1);
	}
	if (!existsSync(live(id))) {
		print({ code: "not_found", status: 404 });
		process.exit(1);
	}
	const current = readFileSync(live(id), "utf8");
	print({ sandbox: { id, state: current } });
	if (current === "stopping") writeFileSync(live(id), process.env.FAKE_BOAT_STOPPED || "stopped");
} else if (command === "list") {
	const ids = readdirSync(state).filter((file) => file.startsWith("live-")).map((file) => file.slice(5));
	const sandboxes = ids.map((sandbox) => ({ id: sandbox, state: readFileSync(live(sandbox), "utf8") }));
	const matches = process.argv.includes("repo=" + (process.env.FAKE_BOAT_REPO || "wallpaperdb"));
	print({ sandboxes: matches ? sandboxes.filter((sandbox) => rest.includes("s") && sandbox.state === "stopped") : [] });
} else if (command === "stop") {
	// Like boat, a stop erases a sandbox that has no snapshots.
	if (existsSync(snapshot(id))) writeFileSync(live(id), "stopping");
	else rmSync(live(id), { force: true });
} else if (command === "snapshots") {
	const ids = readdirSync(state).filter((file) => file.startsWith("snapshot-")).map((file) => file.slice(9));
	const padding = "x".repeat(Number(process.env.FAKE_BOAT_SNAPSHOT_BYTES || "0"));
	print({ snapshots: ids.map((sandboxId) => ({ sandboxId, padding })) });
} else if (command === "snapshot") {
	if (rest.includes(process.env.FAKE_BOAT_UNDELETABLE)) {
		print({ error: "deletion refused" });
		process.exit(1);
	}
	rmSync(snapshot(rest[rest.indexOf("--all") + 1]), { force: true });
} else if (command === "ssh") {
	mkdirSync(home, { recursive: true });
	const result = spawnSync("sh", ["-c", rest.join(" ")], { cwd: home, env: { ...process.env, HOME: home }, stdio: "inherit" });
	process.exit(result.status ?? 1);
} else if (command === "forward") {
	process.exit(0);
} else if (command === "exec") {
	print({ type: "attached" });
	if (process.env.FAKE_BOAT_EXECUTES) {
		const [program, ...args] = rest.slice(rest.indexOf("--") + 1);
		const result = spawnSync(program, args, {
			cwd: join(home, rest[rest.indexOf("--cwd") + 1]),
			encoding: "utf8",
			env: { PATH: process.env.PATH, HOME: home, MISE_TRUSTED_CONFIG_PATHS: home, MISE_OFFLINE: "1" },
			stdio: ["ignore", "pipe", "inherit"],
		});
		print({ data: result.stdout });
		print({ type: "exit", exitCode: result.status });
	} else {
		const script = rest[rest.indexOf("-lc") + 1];
		appendFileSync(join(state, "scripts"), script + "\\n");
		print({ data: "ran " + script.trim().split("\\n").pop() + "\\n" });
		print({ type: "exit", exitCode: 0 });
	}
}
`;

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "boat-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const bin = join(root, "bin");
	const state = join(root, "state");
	const config = join(root, "config", "wallpaperdb");
	const checkout = join(root, "checkout");
	for (const directory of [bin, state, config, checkout])
		mkdirSync(directory, { recursive: true });
	writeFileSync(join(bin, "boat"), fakeBoat);
	chmodSync(join(bin, "boat"), 0o755);
	writeFileSync(join(config, "secrets.env"), "CLERK_SECRET_KEY=sk_test_x\n");

	const git = (...args: string[]) =>
		spawnSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).stdout;
	git("init", "-q", "-b", "main");
	writeFileSync(join(checkout, ".gitignore"), "*.log\n.boat/\n.worktree\n");
	writeFileSync(join(checkout, "tracked.txt"), "committed\n");
	mkdirSync(join(checkout, "scripts"));
	copyFileSync(projectMise, join(checkout, "scripts", "project-mise.sh"));
	writeFileSync(join(checkout, "mise.toml"), projectConfig);
	mkdirSync(join(checkout, "pinned"));
	writeFileSync(join(checkout, "pinned", "pnpm"), "#!/bin/sh\necho pinned\n");
	chmodSync(join(checkout, "pinned", "pnpm"), 0o755);
	git("add", "-A");
	git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");

	const boatEnv = {
		PATH: `${bin}:${process.env.PATH}`,
		FAKE_BOAT_STATE: state,
		XDG_CONFIG_HOME: join(root, "config"),
	};
	const boat = (
		command: string,
		env: Record<string, string> = {},
	): { status: number | null; stdout: string; stderr: string } =>
		spawnSync("node", [script, command], {
			cwd: checkout,
			encoding: "utf8",
			env: {
				...process.env,
				...boatEnv,
				BOAT_NAME: "",
				FAKE_BOAT_EXECUTES: command === "run" ? "1" : "",
				...env,
			},
		});
	const makeBoatRun = (args: string) => {
		symlinkSync(script, join(checkout, "scripts", "boat.ts"));
		return spawnSync(
			"make",
			["-f", makefile, "SHELL=/bin/sh", "boat-run", `ARGS=${args}`],
			{
				cwd: checkout,
				encoding: "utf8",
				env: { ...makeEnv, ...boatEnv, BOAT: "", FAKE_BOAT_EXECUTES: "1" },
			},
		);
	};
	const sandbox = join(state, "home");
	return {
		root,
		sandboxState: (id: string) => {
			const file = join(state, `live-${id}`);
			return existsSync(file) ? readFileSync(file, "utf8") : "erased";
		},
		expire: (id: string) => writeFileSync(join(state, `live-${id}`), "stopped"),
		hasSnapshot: (id: string) => existsSync(join(state, `snapshot-${id}`)),
		checkout,
		sandbox,
		git,
		boat,
		makeBoatRun,
		calls: () => readFileSync(join(state, "calls"), "utf8"),
		scripts: () => readFileSync(join(state, "scripts"), "utf8"),
		remoteStatus: () =>
			spawnSync(
				"git",
				["-C", join(sandbox, "wallpaperdb"), "status", "--porcelain"],
				{
					encoding: "utf8",
				},
			).stdout,
	};
}

describe("boat sandbox", commandTests, () => {
	test("start records a new sandbox and mirrors the checkout with its uncommitted changes", (t) => {
		const f = fixture(t);
		writeFileSync(join(f.checkout, "tracked.txt"), "edited\n");
		writeFileSync(join(f.checkout, "untracked.txt"), "new\n");
		writeFileSync(join(f.checkout, "debug.log"), "ignored\n");

		const result = f.boat("start");

		expect(result.status, result.stderr).toBe(0);
		expect(
			readFileSync(join(f.checkout, ".boat", "default"), "utf8").trim(),
		).toBe("bx_fake1");
		const remote = join(f.sandbox, "wallpaperdb");
		expect(readFileSync(join(remote, "tracked.txt"), "utf8")).toBe("edited\n");
		expect(readFileSync(join(remote, "untracked.txt"), "utf8")).toBe("new\n");
		expect(existsSync(join(remote, "debug.log"))).toBe(false);
		expect(f.remoteStatus()).toBe(" M tracked.txt\n?? untracked.txt\n");
		expect(result.stdout).toContain(
			"ran make run PACKAGE=factory-frontend SCRIPT=test:browser:install",
		);
	});

	test("start allows memory overcommit before it installs", (t) => {
		const f = fixture(t);

		expect(f.boat("start").status).toBe(0);

		expect(f.scripts()).toMatch(
			/^sudo -n sysctl -w vm\.overcommit_memory=1 \|\| true$[\s\S]*^make install$/m,
		);
	});

	test("start copies the user's secrets into a private file on the sandbox", (t) => {
		const f = fixture(t);

		expect(f.boat("start").status).toBe(0);

		const secrets = join(f.sandbox, ".config", "wallpaperdb", "secrets.env");
		expect(readFileSync(secrets, "utf8")).toBe("CLERK_SECRET_KEY=sk_test_x\n");
		expect(statSync(secrets).mode & 0o777).toBe(0o600);
	});

	test("a second start reuses the live sandbox, resets its lifetime and removes deleted files", (t) => {
		const f = fixture(t);
		writeFileSync(join(f.checkout, "untracked.txt"), "new\n");
		expect(f.boat("start").status).toBe(0);
		rmSync(join(f.checkout, "untracked.txt"));

		const result = f.boat("start", { BOAT_HOURS: "3" });

		expect(result.status, result.stderr).toBe(0);
		expect(f.calls().match(/^new /gm)).toHaveLength(1);
		expect(f.calls()).toContain("extend bx_fake1 --hours 3");
		expect(existsSync(join(f.sandbox, "wallpaperdb", "untracked.txt"))).toBe(
			false,
		);
	});

	test("run syncs a new local commit, relays the command's output and returns its exit code", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);
		writeFileSync(join(f.checkout, "tracked.txt"), "second commit\n");
		f.git(
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"commit",
			"-qam",
			"second",
		);

		const result = f.boat("run", {
			ARGS: "cat tracked.txt; exit 3",
		});

		expect(result.status).toBe(3);
		expect(result.stdout).toBe("second commit\n");
		expect(
			readFileSync(join(f.sandbox, "wallpaperdb", "tracked.txt"), "utf8"),
		).toBe("second commit\n");
		expect(f.remoteStatus()).toBe("");
	});

	test("run gives commands the tools and environment pinned in mise.toml", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("run", {
			ARGS: 'pnpm --version; echo "$PROJECT_SETTING"',
		});

		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe("pinned\nfrom mise.toml\n");
	});

	test.for([
		{
			syntax: "shell variables and substitutions",
			command: `for f in a b; do echo "$f \${f} $(basename "$HOME") $(basename "$(pwd)") $(($$ > 0))"; done`,
			output: "a a home wallpaperdb 1\nb b home wallpaperdb 1\n",
		},
		{
			syntax: "quotes and backslashes",
			command: String.raw`printf '%s\n' 'a  "b" $HOME' "it's \$5" c\ d`,
			output: `a  "b" $HOME\nit's $5\nc d\n`,
		},
		{
			syntax: "a substitution that is an invalid Make function call",
			command: `printf 'k:1' >a; printf 'k:2' >b; echo "$(join -t: a b)"`,
			output: "k:1:2\n",
		},
		{
			syntax: "a command that is only a shell variable",
			command: "$x",
			output: "from x\n",
		},
		{
			syntax: "several lines with a pipe",
			command: "printf 'b\\na\\n' |\n\tsort\necho done",
			output: "a\nb\ndone\n",
		},
	])(
		"make boat-run passes $syntax to the sandbox unchanged",
		({ command, output }, t) => {
			const f = fixture(t);
			expect(f.boat("start").status).toBe(0);

			const result = f.makeBoatRun(command);

			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe(output);
		},
	);

	test("make boat-run does not run Make's shell function on the host", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);
		const hostFile = join(f.root, "ran-on-host");

		const result = f.makeBoatRun(`echo sandbox $(shell touch ${hostFile})`);

		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe("sandbox\n");
		expect(existsSync(hostFile)).toBe(false);
	});

	test("make boat-run rejects a blank command", (t) => {
		const result = fixture(t).makeBoatRun(" ");

		expect(result.status).toBe(2);
		expect(result.stderr).toContain("boat-run requires ARGS=");
	});

	test("run mirrors a new local commit past the sandbox's own commit hooks", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);
		const hook = join(f.sandbox, "wallpaperdb", ".git", "hooks", "pre-commit");
		writeFileSync(hook, "#!/bin/sh\nexit 1\n");
		chmodSync(hook, 0o755);
		writeFileSync(join(f.checkout, "tracked.txt"), "second commit\n");
		f.git(
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"commit",
			"-qam",
			"second",
		);

		const result = f.boat("run", { ARGS: "true" });

		expect(result.status, result.stderr).toBe(0);
		expect(f.remoteStatus()).toBe("");
	});

	test("run without a recorded sandbox asks for boat-start", (t) => {
		const f = fixture(t);

		const result = f.boat("run", { ARGS: "make ci" });

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Run make boat-start first");
		expect(existsSync(join(f.sandbox))).toBe(false);
	});

	test("BOAT names a separate sandbox for the same worktree", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);

		expect(f.boat("start", { BOAT_NAME: "second" }).status).toBe(0);

		expect(
			readFileSync(join(f.checkout, ".boat", "default"), "utf8").trim(),
		).toBe("bx_fake1");
		expect(
			readFileSync(join(f.checkout, ".boat", "second"), "utf8").trim(),
		).toBe("bx_fake2");
	});

	test("start leaves boat's CPU and memory monitoring on", (t) => {
		const f = fixture(t);

		expect(f.boat("start").status).toBe(0);

		expect(f.calls()).toMatch(/^new /m);
		expect(f.calls()).not.toContain("--no-monitoring");
	});

	test("stop keeps the stopped sandbox, discards its snapshots and forgets it", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("stop");

		expect(result.status, result.stderr).toBe(0);
		expect(f.sandboxState("bx_fake1")).toBe("stopped");
		expect(f.hasSnapshot("bx_fake1")).toBe(false);
		expect(existsSync(join(f.checkout, ".boat", "default"))).toBe(false);
	});

	test("stop reports a sandbox that keeps running and still records it", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("stop", { FAKE_BOAT_STOPPED: "running" });

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("bx_fake1 is still running");
		expect(existsSync(join(f.checkout, ".boat", "default"))).toBe(true);
	});

	test("stop keeps the record when boat can't report the sandbox", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("stop", { FAKE_BOAT_OFFLINE: "1" });

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("could not reach the API");
		expect(existsSync(join(f.checkout, ".boat", "default"))).toBe(true);
	});

	test("stop discards the snapshots of a failed sandbox and forgets it", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);

		const result = f.boat("stop", { FAKE_BOAT_STOPPED: "error" });

		expect(result.status, result.stderr).toBe(0);
		expect(f.hasSnapshot("bx_fake1")).toBe(false);
		expect(existsSync(join(f.checkout, ".boat", "default"))).toBe(false);
	});

	test("start discards expired snapshots from a snapshot list of several megabytes", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);
		f.expire("bx_fake1");

		const result = f.boat("start", { FAKE_BOAT_SNAPSHOT_BYTES: "3000000" });

		expect(result.status, result.stderr).toBe(0);
		expect(f.hasSnapshot("bx_fake1")).toBe(false);
	});

	test("stop forgets a sandbox that boat already erased", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);
		rmSync(join(f.root, "state", "live-bx_fake1"));

		const result = f.boat("stop");

		expect(result.status, result.stderr).toBe(0);
		expect(existsSync(join(f.checkout, ".boat", "default"))).toBe(false);
	});

	test("start discards the snapshots of expired sandboxes but not of running ones", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);
		expect(f.boat("start", { BOAT_NAME: "second" }).status).toBe(0);
		f.expire("bx_fake1");

		const result = f.boat("start");

		expect(result.status, result.stderr).toBe(0);
		expect(f.sandboxState("bx_fake1")).toBe("stopped");
		expect(f.hasSnapshot("bx_fake1")).toBe(false);
		expect(f.hasSnapshot("bx_fake2")).toBe(true);
	});

	test("start warns about a snapshot it can't discard and discards the others", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);
		expect(f.boat("start", { BOAT_NAME: "second" }).status).toBe(0);
		f.expire("bx_fake1");
		f.expire("bx_fake2");

		const result = f.boat("start", { FAKE_BOAT_UNDELETABLE: "bx_fake1" });

		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toContain("deletion refused");
		expect(f.hasSnapshot("bx_fake1")).toBe(true);
		expect(f.hasSnapshot("bx_fake2")).toBe(false);
	});

	test("start leaves the snapshots of other repositories' sandboxes alone", (t) => {
		const f = fixture(t);
		expect(f.boat("start").status).toBe(0);
		f.expire("bx_fake1");

		expect(f.boat("start", { FAKE_BOAT_REPO: "other" }).status).toBe(0);

		expect(f.hasSnapshot("bx_fake1")).toBe(true);
	});

	test("sandbox commands take this worktree's slot", (t) => {
		const f = fixture(t);
		writeFileSync(
			join(f.checkout, ".worktree"),
			"WORKTREE_SLOT=7\nINGRESS_PORT=8070\n",
		);

		expect(f.boat("start").status).toBe(0);
		const result = f.boat("run", { ARGS: "echo $WALLPAPERDB_WORKTREE_SLOT" });

		expect(f.scripts()).toContain("WALLPAPERDB_WORKTREE_SLOT=7");
		expect(result.stdout).toBe("7\n");
	});

	test("forward uses this worktree's ingress port and refuses a sandbox on another", (t) => {
		const f = fixture(t);
		writeFileSync(
			join(f.checkout, ".worktree"),
			"WORKTREE_SLOT=7\nINGRESS_PORT=8070\n",
		);
		expect(f.boat("start").status).toBe(0);
		const remote = join(f.sandbox, "wallpaperdb", ".worktree");

		writeFileSync(remote, "WORKTREE_SLOT=0\nINGRESS_PORT=8000\n");
		const stale = f.boat("forward");
		expect(stale.status).toBe(1);
		expect(stale.stderr).toContain(
			"serves port 8000, but this worktree uses 8070",
		);

		writeFileSync(remote, "WORKTREE_SLOT=7\nINGRESS_PORT=8070\n");
		expect(f.boat("forward").status).toBe(0);
		expect(f.calls()).toContain("forward bx_fake1 --remote 8070 --local 8070");
	});
	test("start gives the sandbox the Turbo remote cache only when the user has a token", (t) => {
		const f = fixture(t);
		const turbo = join(f.sandbox, ".config", "wallpaperdb", "turbo.env");
		const secrets = join(f.root, "config", "wallpaperdb", "secrets.env");
		const key = "TURBO_REMOTE_CACHE_SIGNATURE_KEY=key\n";

		writeFileSync(secrets, `TURBO_TEAM=team\n${key}`);
		expect(f.boat("start").status).toBe(0);
		expect(readFileSync(turbo, "utf8")).toBe("");

		writeFileSync(secrets, `X=1\nTURBO_TEAM=team\nTURBO_TOKEN=token\n${key}`);
		expect(f.boat("start").status).toBe(0);
		expect(readFileSync(turbo, "utf8")).toBe(`TURBO_TOKEN=token\n${key}`);
		expect(statSync(turbo).mode & 0o777).toBe(0o600);
	});
});
