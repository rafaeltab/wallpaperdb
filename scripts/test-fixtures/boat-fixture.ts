import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "vitest";
import { env as makeEnv } from "../lib/make-dry-run.ts";

const script = new URL("../boat.ts", import.meta.url).pathname;
const makefile = new URL("../../Makefile", import.meta.url).pathname;
const projectMise = new URL("../project-mise.sh", import.meta.url).pathname;

// A stand-in boat CLI: `ssh` runs in a local directory that plays the sandbox home.
// `exec` runs boat-run commands there too, but only records what boat-start would install.
const fakeBoat = `#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const { constants } = require("node:os");
const { join } = require("node:path");
const state = process.env.FAKE_BOAT_STATE;
const home = join(state, "home");
const [command, id, ...rest] = process.argv.slice(2);
appendFileSync(join(state, "calls"), [command, id, ...rest].join(" ") + "\\n");
const live = (sandbox) => join(state, "live-" + sandbox);
const snapshot = (sandbox) => join(state, "snapshot-" + sandbox);
const print = (value) => console.log(JSON.stringify(value));
const fail = (error) => {
	print({ event: "error", ...error });
	process.exit(1);
};
// Teardown ends these process groups, because boat.ts gives boat one of its own.
const recordGroup = (pid) => appendFileSync(join(state, "groups"), pid + "\\n");
const hang = () => {
	recordGroup(process.pid);
	setInterval(() => {}, 1000);
};
const stopped = existsSync(live(id)) && readFileSync(live(id), "utf8") === "stopped";
if (stopped && (command === "ssh" || command === "exec")) {
	fail({ code: "machine_not_running", error: "Sandbox " + id + " is stopped.", status: 409 });
} else if (command === "limits") {
	print({ canStart: false, startBlockedReason: "start limit full", activeSandboxes: 4, maxActiveSandboxes: 100, starts: { minute: { remaining: 12 }, hour: { remaining: 0 }, day: { remaining: 140 } } });
} else if (command === "new" && process.env.FAKE_BOAT_NEW === "rate-limited") {
	fail({ code: "rate_limited", error: "The hour window is full.", status: 429 });
} else if (command === "new") {
	const count = existsSync(join(state, "count")) ? Number(readFileSync(join(state, "count"), "utf8")) + 1 : 1;
	writeFileSync(join(state, "count"), String(count));
	writeFileSync(live("bx_fake" + count), "idle");
	if (!process.argv.includes("--no-snapshots")) writeFileSync(snapshot("bx_fake" + count), "");
	if (process.env.FAKE_BOAT_NEW === "reports-late") spawnSync("sleep", ["1"]);
	print({ event: "created", id: "bx_fake" + count });
	if (process.env.FAKE_BOAT_NEW === "fails") {
		writeFileSync(live("bx_fake" + count), "error");
		fail({ code: "service_unavailable", error: "Your box could not start.", status: 503 });
	}
	if (["hangs", "reports-late"].includes(process.env.FAKE_BOAT_NEW)) {
		writeFileSync(live("bx_fake" + count), "starting");
		hang();
	} else print({ event: "ready", id: "bx_fake" + count });
} else if (command === "info") {
	if (process.env.FAKE_BOAT_OFFLINE || existsSync(join(state, "offline"))) {
		print({ error: "could not reach the API" });
		process.exit(1);
	}
	if (!existsSync(live(id))) {
		print({ code: "not_found", status: 404 });
		process.exit(1);
	}
	const current = readFileSync(live(id), "utf8");
	print({ sandbox: { id, state: current, type: "small" } });
	if (current === "starting") writeFileSync(live(id), "ready");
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
} else if (command === "ssh" && process.env.FAKE_BOAT_SSH === "hangs") {
	hang();
} else if (command === "ssh" && process.env.FAKE_BOAT_SSH === "fails") {
	console.error("from stderr " + process.env.FAKE_BOAT_SSH_ERROR);
	fail({ error: "from stdout " + process.env.FAKE_BOAT_SSH_ERROR });
} else if (command === "ssh") {
	mkdirSync(home, { recursive: true });
	const result = spawnSync("sh", ["-c", rest.join(" ")], { cwd: home, env: { ...process.env, HOME: home }, stdio: "inherit" });
	process.exit(result.status ?? 1);
} else if (command === "forward") {
	process.exit(0);
} else if (command === "exec" && rest[0] === "--kill") {
	spawnSync("sleep", [process.env.FAKE_BOAT_KILL_SECONDS || "0"]);
	process.kill(-Number(rest[1]), "SIGTERM");
	print({ processId: Number(rest[1]), running: false, signaled: true });
} else if (command === "exec" && process.env.FAKE_BOAT_EXEC_SIGNAL) {
	print({ type: "attached", processId: 1 });
	print({ type: "exit", exitCode: null, signal: process.env.FAKE_BOAT_EXEC_SIGNAL });
} else if (command === "extend" && process.env.FAKE_BOAT_EXTEND === "over-limit") {
	fail({ code: "billing_required", error: "The wallet is empty.", status: 402 });
} else if (command === "exec" && process.env.FAKE_BOAT_EXEC_LOSES) {
	print({ type: "attached", processId: 1 });
	if (process.env.FAKE_BOAT_EXEC_LOSES === "connection") writeFileSync(join(state, "offline"), "");
	else writeFileSync(live(id), process.env.FAKE_BOAT_EXEC_LOSES);
	print({ type: "error", error: "box_unresponsive", message: "Sandbox " + id + " did not answer." });
	process.exit(1);
} else if (command === "exec" && process.env.FAKE_BOAT_EXECUTES) {
	const [program, ...args] = rest.slice(rest.indexOf("--") + 1);
	const child = spawn(program, args, {
		cwd: join(home, rest[rest.indexOf("--cwd") + 1]),
		detached: true,
		env: { PATH: process.env.PATH, HOME: home, MISE_TRUSTED_CONFIG_PATHS: home, MISE_OFFLINE: "1" },
		stdio: ["ignore", "pipe", "inherit"],
	});
	recordGroup(child.pid);
	print({ type: "attached", processId: child.pid });
	child.stdout.setEncoding("utf8").on("data", (data) => print({ type: "stdout", data }));
	child.on("close", (code, signal) => print({ type: "exit", exitCode: code ?? 128 + constants.signals[signal] }));
} else if (command === "exec") {
	const script = rest[rest.indexOf("-lc") + 1];
	appendFileSync(join(state, "scripts"), script + "\\n");
	print({ type: "attached", processId: 1 });
	print({ data: "ran " + script.trim().split("\\n").pop() + "\\n" });
	print({ type: "exit", exitCode: Number(process.env.FAKE_BOAT_BOOTSTRAP_STATUS || "0") });
}
`;

export function boatFixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "boat-"));
	t.onTestFinished(() => {
		const groups = join(root, "state", "groups");
		for (const group of existsSync(groups)
			? readFileSync(groups, "utf8").trim().split("\n")
			: [])
			spawnSync("kill", ["-KILL", "--", `-${group}`]);
		rmSync(root, { recursive: true, force: true });
	});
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
	git("add", "-A");
	git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");

	const boatEnv = {
		PATH: `${bin}:${process.env.PATH}`,
		FAKE_BOAT_STATE: state,
		XDG_CONFIG_HOME: join(root, "config"),
	};
	const options = (command: string, env: Record<string, string>) => ({
		cwd: checkout,
		env: {
			...process.env,
			...boatEnv,
			BOAT_NAME: "",
			FAKE_BOAT_EXECUTES: command === "run" ? "1" : "",
			...env,
		},
	});
	const boat = (
		command: string,
		env: Record<string, string> = {},
	): { status: number | null; stdout: string; stderr: string } =>
		spawnSync("node", [script, command], {
			...options(command, env),
			encoding: "utf8",
			timeout: 60_000,
		});
	/** Leaves a command running, in a process group of its own like a terminal's. */
	const inBackground = (
		command: string,
		args: string[],
		env: NodeJS.ProcessEnv,
	) => {
		const child = spawn(command, args, {
			cwd: checkout,
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const output = { stdout: "", stderr: "" };
		child.stdout
			.setEncoding("utf8")
			.on("data", (data) => (output.stdout += data));
		child.stderr
			.setEncoding("utf8")
			.on("data", (data) => (output.stderr += data));
		const ended = new Promise<number | null>((resolve) =>
			child.on("close", resolve),
		);
		t.onTestFinished(() => void child.kill("SIGKILL"));
		return {
			output,
			ended,
			signal: (signal: NodeJS.Signals) => child.kill(signal),
			signalGroup: (signal: NodeJS.Signals) =>
				process.kill(-(child.pid ?? Number.NaN), signal),
		};
	};
	const boatInBackground = (
		command: string,
		env: Record<string, string> = {},
	) => inBackground("node", [script, command], options(command, env).env);
	const makeBoatRunArgs = (args: string) => {
		symlinkSync(script, join(checkout, "scripts", "boat.ts"));
		return ["-f", makefile, "SHELL=/bin/sh", "boat-run", `ARGS=${args}`];
	};
	const makeBoatRunEnv = {
		...makeEnv,
		...boatEnv,
		BOAT: "",
		FAKE_BOAT_EXECUTES: "1",
	};
	const makeBoatRun = (args: string) =>
		spawnSync("make", makeBoatRunArgs(args), {
			cwd: checkout,
			encoding: "utf8",
			env: makeBoatRunEnv,
		});
	const makeBoatRunInBackground = (args: string) =>
		inBackground("make", makeBoatRunArgs(args), makeBoatRunEnv);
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
		boatInBackground,
		makeBoatRun,
		makeBoatRunInBackground,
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
