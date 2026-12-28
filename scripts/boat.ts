#!/usr/bin/env node
/**
 * Drives this worktree's boat.dev sandbox: start or reuse it, mirror the
 * checkout into it, run commands there, forward its ingress, and stop it.
 * Make exposes it as the boat-* targets.
 */
import {
	type ChildProcess,
	type SpawnSyncOptions,
	spawnSync,
} from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
	BoatError,
	capture,
	check,
	jsonLines,
	killTimeoutSeconds,
	printed,
	stream,
} from "./lib/boat-cli.ts";
import { resolveSecretEnvPath } from "./lib/user-secrets.ts";

// boat is a global mise tool; the project lockfile, which Make enforces, does not list it.
delete process.env.MISE_LOCKED;

const name = process.env.BOAT_NAME || "default";
const machineType = process.env.BOAT_TYPE || "large";
const hours = Number(process.env.BOAT_HOURS || "2");
// Recorded as soon as boat accepts the sandbox, because it costs money from then on.
const stateFile = join(".boat", name);
// Holds the sandbox's id once its setup finished.
const readyFile = `${stateFile}.ready`;
const checkout = "wallpaperdb";
const startingStates = new Set([
	"init",
	"provisioning",
	"starting",
	"provisioned",
	"cloning",
]);
const liveStates = new Set([...startingStates, "ready", "idle", "running"]);
/**
 * Exit code when the sandbox is gone or can't be reached, so the command did
 * not run or its result is unknown. Ordinary commands don't return it: it is
 * outside the ranges of sysexits, shells, signals and ssh.
 */
const sandboxFailure = 222;
const sshTimeoutSeconds = Number(process.env.BOAT_SSH_TIMEOUT || "60");
// Statuses boat uses for plan, payment and rate limits.
const limitStatuses = new Set<unknown>([402, 403, 429]);
// The sandbox takes this worktree's slot, so its ports match the ones forwarded here.
const localWorktree = existsSync(".worktree")
	? readFileSync(".worktree", "utf8")
	: "";
const worktreeValue = (worktree: string, key: string, fallback: string) =>
	new RegExp(`^${key}=(\\d+)$`, "m").exec(worktree)?.[1] ?? fallback;
const remotePath = `export PATH=$HOME/.local/bin:$PATH WALLPAPERDB_WORKTREE_SLOT=${worktreeValue(localWorktree, "WORKTREE_SLOT", "0")}`;
const bootstrap = [
	"set -e",
	remotePath,
	// Knip's parser reserves a buffer larger than a small sandbox's memory, which
	// the kernel refuses by default although Knip uses only a part of it.
	"sudo -n sysctl -w vm.overcommit_memory=1 || true",
	"command -v mise >/dev/null || curl -fsSL https://mise.run | sh",
	"mise trust -q mise.toml",
	"make install",
	"mise exec -- node scripts/setup-worktree.ts",
	"make run PACKAGE=factory-frontend SCRIPT=test:browser:install",
].join("\n");

const makeTarget = (target: string) =>
	`make ${target}${name === "default" ? "" : ` BOAT=${name}`}`;

function recordedId() {
	return existsSync(stateFile) ? readFileSync(stateFile, "utf8").trim() : "";
}

function requireId() {
	const id = recordedId();
	if (!id)
		throw new BoatError(
			`No sandbox recorded in ${stateFile}. Run ${makeTarget("boat-start")} first.`,
		);
	return id;
}

function field(value: unknown, key: string): unknown {
	return value && typeof value === "object"
		? Reflect.get(value, key)
		: undefined;
}

/** Undefined only when boat no longer has the sandbox. */
function sandboxInfo(id: string) {
	const result = capture("boat", ["info", id, "--json"]);
	const output = jsonLines(`${result.stdout}\n${result.stderr}`);
	if (output.some((line) => line.code === "not_found")) return undefined;
	const sandbox = field(output[0], "sandbox");
	const state = field(sandbox, "state");
	if (result.status !== 0 || typeof state !== "string")
		throw new BoatError(
			`boat info ${id} failed (${result.status}): ${printed(result)}\nCheck boat status, then try again.`,
		);
	return { state, type: String(field(sandbox, "type")) };
}

function sandboxState(id: string) {
	return sandboxInfo(id)?.state;
}

function isLive(id: string) {
	return liveStates.has(sandboxState(id) ?? "");
}

function goneReason(id: string) {
	const state = sandboxState(id);
	if (liveStates.has(state ?? "")) return undefined;
	return `Sandbox ${id} ${state ? `is ${state}` : "no longer exists"}. Run ${makeTarget("boat-start")} to create a new one.`;
}

function requireLive(id: string) {
	const gone = goneReason(id);
	if (gone) throw new BoatError(gone);
}

async function leaveStates(id: string, states: Set<string>) {
	const deadline = Date.now() + 5 * 60_000;
	let state = sandboxState(id);
	while (states.has(state ?? "") && Date.now() < deadline) {
		await setTimeout(1000);
		state = sandboxState(id);
	}
	return state;
}

/** Keeps a failure to reach the sandbox apart from the exit code of a command that ran there. */
function reachSandbox(action: () => void) {
	try {
		action();
	} catch (error) {
		if (!(error instanceof BoatError)) throw error;
		throw new BoatError(error.message, sandboxFailure);
	}
}

function requireReady(id: string) {
	if (existsSync(readyFile) && readFileSync(readyFile, "utf8").trim() === id)
		return;
	throw new BoatError(
		`${readyFile} does not confirm that the setup of ${id} finished. Run ${makeTarget("boat-start")}; it reuses this sandbox.`,
	);
}

function discardSnapshots(id: string) {
	check("boat", ["snapshot", "delete", "--all", id, "--yes", "--json"]);
}

function listIds(args: string[], list: string, key: string) {
	const output = check("boat", [...args, "--json"], {
		maxBuffer: 256 * 1024 * 1024,
	});
	return new Set(
		jsonLines(output)
			.flatMap((page) => page[list])
			.map((item) => field(item, key))
			.filter((id) => typeof id === "string"),
	);
}

/**
 * Stopped sandboxes stay on boat so their CPU and memory usage can be read
 * later. Their snapshots hold the copied secrets and are never resumed.
 */
function discardExpiredSnapshots() {
	warnOnFailure(() => {
		const withSnapshots = listIds(
			["snapshots", "--all"],
			"snapshots",
			"sandboxId",
		);
		const stopped = listIds(
			["list", "--label", "repo=wallpaperdb", "--filter", "s"],
			"sandboxes",
			"id",
		);
		for (const id of stopped)
			if (withSnapshots.has(id)) warnOnFailure(() => discardSnapshots(id));
	});
}

function warnOnFailure(cleanup: () => void) {
	try {
		cleanup();
	} catch (error) {
		if (!(error instanceof BoatError)) throw error;
		console.error(`Could not discard old snapshots: ${error.message}`);
	}
}

function sandboxName() {
	const branch = capture("git", ["branch", "--show-current"]).stdout.trim();
	return `wallpaperdb-${branch || "detached"}-${name}`
		.replace(/[^A-Za-z0-9-]+/g, "-")
		.slice(0, 120);
}

function limitsAfter(lines: Record<string, unknown>[]) {
	if (!lines.some((line) => limitStatuses.has(line.status))) return "";
	const [limits] = jsonLines(capture("boat", ["limits", "--json"]).stdout);
	const left = (period: string) =>
		field(field(field(limits, "starts"), period), "remaining") ?? "?";
	return [
		`\nboat limits: ${limits?.activeSandboxes ?? "?"} of ${limits?.maxActiveSandboxes ?? "?"} sandboxes active;`,
		`starts left: ${left("minute")} this minute, ${left("hour")} this hour, ${left("day")} today.`,
		limits?.startBlockedReason ? `Blocked: ${limits.startBlockedReason}.` : "",
		"Run boat limits --all for the ways past a limit.",
	]
		.filter(Boolean)
		.join(" ");
}

async function create() {
	const lines: Record<string, unknown>[] = [];
	let id: string | undefined;
	const { status, interrupted } = await stream(
		[
			"new",
			"--type",
			machineType,
			"--ttl",
			String(Math.round(hours * 3600)),
			"--no-env",
			"--name",
			sandboxName(),
			"--label",
			"repo=wallpaperdb",
			"--json",
		],
		(line) => {
			lines.push(line);
			if (id !== undefined || typeof line.id !== "string") return;
			id = line.id;
			mkdirSync(".boat", { recursive: true });
			writeFileSync(stateFile, `${id}\n`);
		},
		(child) => id !== undefined && child.kill(),
	);
	const next = id
		? `${stateFile} records ${id}; ${makeTarget("boat-stop")} stops it.`
		: "boat reported no sandbox; boat list shows whether it still made one.";
	if (interrupted !== undefined)
		throw new BoatError(`Interrupted. ${next}`, interrupted);
	const ready = lines.some((line) => line.event === "ready");
	if (id && status === 0 && ready) return id;
	throw new BoatError(
		`boat new failed (${status}): ${lines.map((line) => JSON.stringify(line)).join("\n")}\n${next}${limitsAfter(lines)}`,
	);
}

// Without a limit, SSH waits for minutes on a sandbox that went away.
const shortSsh: SpawnSyncOptions = { timeout: sshTimeoutSeconds * 1000 };

function ssh(id: string, script: string, options: SpawnSyncOptions = {}) {
	return check("boat", ["ssh", id, script], options);
}

/** Commits local HEAD as the sandbox's baseline, so `git status` there matches local. */
function syncBaseline(id: string) {
	const head = check("git", ["rev-parse", "HEAD"]).trim();
	const remoteHead = ssh(
		id,
		`git -C ${checkout} log -1 --format=%s 2>/dev/null || true`,
		shortSsh,
	).trim();
	if (remoteHead === head) return;
	const archive = spawnSync("git", ["archive", "HEAD"], {
		maxBuffer: 1024 * 1024 * 1024,
	});
	if (archive.status !== 0)
		throw new BoatError(`git archive failed: ${archive.stderr}`);
	ssh(
		id,
		[
			"set -e",
			"rm -rf .wallpaperdb-baseline && mkdir .wallpaperdb-baseline",
			"tar -x -C .wallpaperdb-baseline",
			`mkdir -p ${checkout} && cd ${checkout}`,
			"[ -d .git ] || git init -q -b sandbox",
			"git --work-tree ../.wallpaperdb-baseline add -A",
			`git -c user.name=boat -c user.email=boat@localhost commit -q --no-verify --allow-empty -m ${head}`,
			"rm -rf ../.wallpaperdb-baseline",
		].join("\n"),
		{ input: archive.stdout },
	);
}

/** Mirrors files Git would see, deleting what the checkout no longer has. */
function syncFiles(id: string) {
	check(
		"rsync",
		[
			"-a",
			"--delete",
			"--chmod=a+rX",
			"--exclude=/.git",
			"--filter=:- .gitignore",
			"-e",
			"boat ssh",
			"./",
			`${id}:${checkout}/`,
		],
		{ stdio: ["ignore", "ignore", "pipe"] },
	);
}

function syncSecrets(id: string) {
	const secrets = resolveSecretEnvPath();
	ssh(
		id,
		[
			"set -e",
			"umask 077",
			"mkdir -p .config/wallpaperdb",
			"cd .config/wallpaperdb",
			"cat > secrets.env",
			// mise loads turbo.env into every Make command. Without a token, the
			// sandbox gets no remote cache configuration.
			"grep -E '^TURBO_(TOKEN|REMOTE_CACHE_SIGNATURE_KEY)=' secrets.env > turbo.env || true",
			"grep -q '^TURBO_TOKEN=' turbo.env || : > turbo.env",
		].join("\n"),
		{ ...shortSsh, input: existsSync(secrets) ? readFileSync(secrets) : "" },
	);
}

function sync(id: string) {
	syncBaseline(id);
	syncFiles(id);
}

/** boat ends everything the command started, and kills what ignores SIGTERM. */
async function killCommand(
	id: string,
	processId: number,
	client: ChildProcess,
) {
	console.error(`Stopping the command in ${id}.`);
	const lines: string[] = [];
	const { status } = await stream(
		["exec", id, "--kill", String(processId), "--json"],
		(line) => lines.push(JSON.stringify(line)),
		() => false,
		killTimeoutSeconds * 1000,
	);
	if (status === 0) return;
	const failure = new BoatError(
		`boat exec --kill failed (${status}): ${lines.join("\n")}\nProcess ${processId} may still be running in ${id}.`,
	);
	console.error(failure.message);
	client.kill();
}

function lostCommand(id: string, reason: string) {
	let gone: string | undefined;
	try {
		gone = goneReason(id);
	} catch (error) {
		if (!(error instanceof BoatError)) throw error;
	}
	return new BoatError(
		[
			"Lost the command before it reported an exit code.",
			reason,
			gone ??
				`The command may still be running in ${id}; boat ps ${id} lists its processes.`,
		]
			.filter(Boolean)
			.join("\n"),
		sandboxFailure,
	);
}

/** Undefined when the frame doesn't end the command, or boat doesn't know how it ended. */
function exitCodeOf(frame: Record<string, unknown>) {
	if (frame.type !== "exit") return undefined;
	if (typeof frame.exitCode === "number") return frame.exitCode;
	const signal = Object.entries(constants.signals).find(
		([signalName]) => signalName === frame.signal,
	);
	return signal && 128 + signal[1];
}

/** Runs a script in the checkout, relaying its output; args become $1 and up. Resolves to its exit code. */
async function exec(id: string, script: string, ...args: string[]) {
	let processId: number | undefined;
	let exitCode: number | undefined;
	let failure = "";
	let ending: Promise<void> | undefined;
	const { interrupted } = await stream(
		[
			"exec",
			id,
			"--cwd",
			checkout,
			"--timeout",
			"0",
			"--json",
			"--",
			"bash",
			"-lc",
			script,
			"bash",
			...args,
		],
		(frame) => {
			if (typeof frame.data === "string") process.stdout.write(frame.data);
			if (typeof frame.processId === "number") processId = frame.processId;
			exitCode ??= exitCodeOf(frame);
			if (frame.error) failure = String(frame.message ?? frame.error);
		},
		(client) => {
			if (processId === undefined) return false;
			ending = killCommand(id, processId, client);
			return true;
		},
	);
	await ending;
	if (interrupted !== undefined) return interrupted;
	if (exitCode !== undefined) return exitCode;
	throw lostCommand(id, failure);
}

async function reuse() {
	const id = recordedId();
	if (!id) return undefined;
	await leaveStates(id, startingStates);
	const info = sandboxInfo(id);
	if (!info || !liveStates.has(info.state)) return undefined;
	const extended = capture("boat", [
		"extend",
		id,
		"--hours",
		String(hours),
		"--json",
	]);
	if (extended.status !== 0)
		throw new BoatError(
			`boat extend failed (${extended.status}): ${printed(extended)}${limitsAfter(jsonLines(extended.stdout))}`,
		);
	console.log(`Reusing ${id} (${info.type}); it now stops in ${hours}h.`);
	return id;
}

async function start() {
	discardExpiredSnapshots();
	let id = await reuse();
	if (!id) {
		id = await create();
		console.log(`Created ${id} (${machineType}); it stops in ${hours}h.`);
	}
	rmSync(readyFile, { force: true });
	syncSecrets(id);
	sync(id);
	const status = await exec(id, bootstrap);
	if (status === 0) writeFileSync(readyFile, `${id}\n`);
	return status;
}

async function run(command: string) {
	if (!command.trim()) throw new BoatError("Nothing to run.");
	const id = requireId();
	reachSandbox(() => requireLive(id));
	requireReady(id);
	reachSandbox(() => sync(id));
	return exec(
		id,
		[
			remotePath,
			// Like Make recipes: without these, mise installs a tool that mise.lock lacks and adds it there.
			"export MISE_AUTO_INSTALL=false MISE_LOCKED=true",
			'exec scripts/project-mise.sh exec -- bash -c "$1"',
		].join("\n"),
		command,
	);
}

function forward() {
	const id = requireId();
	const worktree = ssh(
		id,
		`cat ${checkout}/.worktree 2>/dev/null || true`,
		shortSsh,
	);
	const port = worktreeValue(localWorktree, "INGRESS_PORT", "8000");
	const remote = worktreeValue(worktree, "INGRESS_PORT", "8000");
	if (remote !== port) {
		throw new BoatError(
			`${id} serves port ${remote}, but this worktree uses ${port}. Run make boat-start, then restart the stack there.`,
		);
	}
	console.log(`Forwarding http://localhost:${port}/web/ to ${id}.`);
	return capture("boat", ["forward", id, "--remote", port, "--local", port], {
		stdio: "inherit",
	}).status;
}

async function stop() {
	const id = recordedId();
	if (!id) {
		console.log(`No sandbox recorded in ${stateFile}.`);
		return 0;
	}
	// --force skips saving the disk, which would only be discarded below.
	const result = capture("boat", ["stop", id, "--force", "--yes", "--json"]);
	if (result.status !== 0 && isLive(id))
		throw new BoatError(`boat stop failed: ${printed(result)}`);
	const state = await leaveStates(id, new Set(["stopping"]));
	if (state === "stopping" || liveStates.has(state ?? ""))
		throw new BoatError(`${id} is still ${state}. Run make boat-stop again.`);
	if (state) discardSnapshots(id);
	rmSync(stateFile);
	rmSync(readyFile, { force: true });
	console.log(
		state
			? `Stopped ${id}. Its usage stays on https://boat.dev/dashboard?tab=sandboxes.`
			: `${id} no longer exists.`,
	);
	return 0;
}

const commands: Record<string, () => number | Promise<number>> = {
	start,
	sync: () => {
		const id = requireId();
		reachSandbox(() => {
			requireLive(id);
			sync(id);
		});
		return 0;
	},
	run: () => run(process.env.ARGS ?? process.argv.slice(3).join(" ")),
	forward,
	stop,
};

const command = commands[process.argv[2] ?? ""];
if (!command) {
	console.error(
		`Usage: boat.ts <${Object.keys(commands).join("|")}> [command]`,
	);
	process.exit(2);
}
try {
	process.exitCode = await command();
} catch (error) {
	if (!(error instanceof BoatError)) throw error;
	console.error(error.message);
	process.exitCode = error.exitCode;
}
