#!/usr/bin/env node
/**
 * Drives this worktree's boat.dev sandbox: start or reuse it, mirror the
 * checkout into it, run commands there, forward its ingress, and delete it.
 * Make exposes it as the boat-* targets.
 */
import { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { resolveSecretEnvPath } from "./lib/user-secrets.ts";

// boat is a global mise tool; the project lockfile, which Make enforces, does not list it.
delete process.env.MISE_LOCKED;

const name = process.env.BOAT_NAME || "default";
const machineType = process.env.BOAT_TYPE || "large";
const hours = Number(process.env.BOAT_HOURS || "2");
const stateFile = join(".boat", name);
const checkout = "wallpaperdb";
const liveStates = new Set([
	"provisioned",
	"cloning",
	"ready",
	"idle",
	"running",
]);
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
	"command -v mise >/dev/null || curl -fsSL https://mise.run | sh",
	"mise trust -q mise.toml",
	"make install",
	"mise exec -- node scripts/setup-worktree.ts",
	"make run PACKAGE=factory-frontend SCRIPT=test:browser:install",
].join("\n");

class BoatError extends Error {}

function capture(
	command: string,
	args: string[],
	options: SpawnSyncOptions = {},
) {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	if (result.error) throw new BoatError(`${command}: ${result.error.message}`);
	return {
		status: result.status ?? 1,
		stdout: String(result.stdout ?? ""),
		stderr: String(result.stderr ?? ""),
	};
}

function check(
	command: string,
	args: string[],
	options: SpawnSyncOptions = {},
) {
	const result = capture(command, args, options);
	if (result.status !== 0)
		throw new BoatError(
			`${command} ${args[0]} failed (${result.status}): ${result.stderr.trim()}`,
		);
	return result.stdout;
}

function jsonLines(text: string): Record<string, unknown>[] {
	return text.split("\n").flatMap((line) => {
		try {
			const value = JSON.parse(line);
			return value && typeof value === "object" ? [value] : [];
		} catch {
			return [];
		}
	});
}

function recordedId() {
	return existsSync(stateFile) ? readFileSync(stateFile, "utf8").trim() : "";
}

function requireId() {
	const id = recordedId();
	if (!id)
		throw new BoatError(
			`No sandbox recorded in ${stateFile}. Run make boat-start${name === "default" ? "" : ` BOAT=${name}`} first.`,
		);
	return id;
}

function isLive(id: string) {
	const result = capture("boat", ["info", id, "--json"]);
	if (result.status !== 0) return false;
	const [info] = jsonLines(result.stdout);
	const sandbox = info?.sandbox ?? info;
	const state =
		sandbox && typeof sandbox === "object" && "state" in sandbox
			? sandbox.state
			: undefined;
	return typeof state === "string" && liveStates.has(state);
}

function sandboxName() {
	const branch = capture("git", ["branch", "--show-current"]).stdout.trim();
	return `wallpaperdb-${branch || "detached"}-${name}`
		.replace(/[^A-Za-z0-9-]+/g, "-")
		.slice(0, 120);
}

function create() {
	const output = check("boat", [
		"new",
		"--type",
		machineType,
		"--ttl",
		String(Math.round(hours * 3600)),
		"--no-env",
		"--no-snapshots",
		"--no-monitoring",
		"--name",
		sandboxName(),
		"--label",
		"repo=wallpaperdb",
		"--json",
	]);
	const ready = jsonLines(output).find((event) => event.event === "ready");
	if (typeof ready?.id !== "string")
		throw new BoatError(`boat new reported no ready sandbox:\n${output}`);
	mkdirSync(".boat", { recursive: true });
	writeFileSync(stateFile, `${ready.id}\n`);
	return ready.id;
}

function ssh(id: string, script: string, options: SpawnSyncOptions = {}) {
	return check("boat", ["ssh", id, script], options);
}

/** Commits local HEAD as the sandbox's baseline, so `git status` there matches local. */
function syncBaseline(id: string) {
	const head = check("git", ["rev-parse", "HEAD"]).trim();
	const remoteHead = capture("boat", [
		"ssh",
		id,
		`git -C ${checkout} log -1 --format=%s 2>/dev/null || true`,
	]).stdout.trim();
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
			// mise loads turbo.env into every Make command. Sandboxes only read the
			// remote cache, so a run on uncommitted changes never feeds CI.
			"grep -E '^TURBO_(TEAM|TOKEN)=' secrets.env > turbo.env || true",
			'[ "$(wc -l < turbo.env)" = 2 ] && echo TURBO_CACHE=local:rw,remote:r >> turbo.env || true',
		].join("\n"),
		{ input: existsSync(secrets) ? readFileSync(secrets) : "" },
	);
}

function sync(id: string) {
	syncBaseline(id);
	syncFiles(id);
}

/** Runs a script in the checkout, relaying its output; resolves to its exit code. */
function exec(id: string, script: string) {
	return new Promise<number>((resolve, reject) => {
		const child = spawn(
			"boat",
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
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		let exitCode: number | undefined;
		createInterface({ input: child.stdout }).on("line", (line) => {
			const [frame] = jsonLines(line);
			if (typeof frame?.data === "string") process.stdout.write(frame.data);
			if (frame?.type === "exit" && typeof frame.exitCode === "number")
				exitCode = frame.exitCode;
		});
		child.on("error", reject);
		child.on("close", (status) => resolve(exitCode ?? status ?? 1));
	});
}

async function start() {
	const existing = recordedId();
	if (existing && isLive(existing)) {
		check("boat", ["extend", existing, "--hours", String(hours), "--json"]);
		console.log(`Reusing ${existing}; it now stops in ${hours}h.`);
		syncSecrets(existing);
		sync(existing);
		return exec(existing, bootstrap);
	}
	const id = create();
	console.log(`Created ${id}; it stops and is erased in ${hours}h.`);
	syncSecrets(id);
	sync(id);
	return exec(id, bootstrap);
}

async function run(command: string) {
	if (!command.trim()) throw new BoatError("Nothing to run.");
	const id = requireId();
	sync(id);
	return exec(id, `${remotePath}\n${command}`);
}

function forward() {
	const id = requireId();
	const worktree = capture("boat", [
		"ssh",
		id,
		`cat ${checkout}/.worktree 2>/dev/null || true`,
	]).stdout;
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

function stop() {
	const id = recordedId();
	if (!id) {
		console.log(`No sandbox recorded in ${stateFile}.`);
		return 0;
	}
	const result = capture("boat", ["delete", id, "--yes", "--json"]);
	if (result.status !== 0 && isLive(id))
		throw new BoatError(`boat delete failed: ${result.stderr.trim()}`);
	rmSync(stateFile);
	console.log(`Deleted ${id}.`);
	return 0;
}

const commands: Record<string, () => number | Promise<number>> = {
	start,
	sync: () => {
		sync(requireId());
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
	process.exitCode = 1;
}
