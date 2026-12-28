import { spawnSync } from "node:child_process";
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

export function boatFixture(t: TestContext) {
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
