#!/usr/bin/env node
/**
 * Repeats `make test-focused` to measure how often a test fails. With BASE, it
 * alternates with a temporary clone of that commit, to prove a flaky-test fix.
 * Make exposes it as `make test-repeat`.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { errorCode, errorMessage } from "./lib/errors.ts";
import {
	classifyRun,
	groupFailures,
	type Outcome,
	splitArguments,
	testNamePattern,
	verdict,
	wilsonLowerBound,
} from "./lib/test-repeat-results.ts";

class Interrupted extends Error {
	readonly exitCode: number;
	constructor(exitCode: number) {
		super("Interrupted");
		this.exitCode = exitCode;
	}
}

interface Side {
	name: string;
	checkout: string;
	runs: number;
	failed: { log: string; failures: { test: string; error: string }[] }[];
}

const root = process.cwd();
const makefile = join(root, "Makefile");
const interruption = new AbortController();

// Nested Make and Git commands must not inherit this run's selectors, or a
// GIT_DIR or GIT_INDEX_FILE that points at the user's checkout.
const env = Object.fromEntries(
	Object.entries(process.env).filter(
		([key]) =>
			!/^(GIT_.*|MAKE(FLAGS|LEVEL|OVERRIDES)|MFLAGS|PACKAGE|ARGS|RUNS|BASE|BURNERS)$/.test(
				key,
			),
	),
);
const processTag = `TEST_REPEAT_ID=${randomUUID()}`;
env.TEST_REPEAT_ID = processTag.split("=")[1];

function count(name: string, fallback?: string) {
	const value = process.env[name] || fallback;
	if (!value || !/^\d+$/.test(value))
		throw new Error(`test-repeat requires ${name}=<number>`);
	return Number(value);
}

/** Finds processes by the tag they inherit, so one that detached itself is not missed. */
function startedProcesses() {
	return readdirSync("/proc").filter((id) => {
		try {
			return (
				/^\d+$/.test(id) &&
				readFileSync(`/proc/${id}/environ`, "utf8").includes(processTag)
			);
		} catch {
			return false; // Another user's process, or one that just ended.
		}
	});
}

function signalProcess(id: string, signal: NodeJS.Signals) {
	try {
		process.kill(Number(id), signal);
	} catch (error) {
		if (errorCode(error) !== "ESRCH") throw error;
	}
}

async function stopStartedProcesses() {
	for (const id of startedProcesses()) signalProcess(id, "SIGTERM");
	for (let waited = 0; ; waited += 100) {
		const remaining = startedProcesses();
		if (remaining.length === 0) return;
		if (waited >= 10_000)
			throw new Error(`Processes ${remaining} did not stop`);
		if (waited >= 5_000)
			for (const id of remaining) signalProcess(id, "SIGKILL");
		await setTimeout(100);
	}
}

/** Runs a command whose processes never outlive this call. */
async function run(command: string, args: string[], cwd: string, log: string) {
	interruption.signal.throwIfAborted();
	const output = openSync(log, "a");
	const child = spawn(command, args, {
		cwd,
		env,
		detached: true,
		stdio: ["ignore", output, output],
	});
	closeSync(output);
	let stopping: Promise<void> | undefined;
	const interrupt = () => {
		stopping = stopStartedProcesses();
	};
	interruption.signal.addEventListener("abort", interrupt);
	const status = await new Promise<number>((resolve, reject) => {
		child.on("error", reject);
		child.on("exit", (code) => resolve(code ?? 1));
	});
	interruption.signal.removeEventListener("abort", interrupt);
	await (stopping ?? stopStartedProcesses());
	interruption.signal.throwIfAborted();
	return status;
}

function resolveCommit(ref: string) {
	const result = spawnSync(
		"git",
		["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
		{ cwd: root, env, encoding: "utf8" },
	);
	if (result.status !== 0) throw new Error(`BASE=${ref} is not a commit here`);
	return result.stdout.trim();
}

/** Clones rather than adding a worktree, so this repository's Git state stays untouched. */
async function checkOut(commit: string, checkout: string, log: string) {
	for (const [command, ...args] of [
		["git", "clone", "--quiet", "--shared", "--no-checkout", root, checkout],
		["git", "-C", checkout, "checkout", "--quiet", "--detach", commit],
		["make", "-C", checkout, "install"],
	]) {
		const status = await run(command, args, root, log);
		if (status !== 0)
			throw new Error(`Preparing BASE failed (${status}); see ${log}`);
	}
	rmSync(log);
}

function startBurners(amount: number) {
	// A burner also stops by itself once this process is gone.
	const burn = `while (process.ppid === ${process.pid});`;
	const burners = Array.from({ length: amount }, () =>
		spawn(process.execPath, ["-e", burn], { stdio: "ignore" }),
	);
	if (amount > 0)
		console.log(
			`Burning CPU in processes ${burners.map(({ pid }) => pid).join()}`,
		);
	return burners;
}

const namesTest = /^(-t|--testNamePattern)(=|$)/;

/** Test names go through the environment, where neither Make nor the shell changes them. */
function focusedArguments(words: string[]) {
	return words
		.map((word, index) => {
			const option = namesTest.exec(word);
			const isName =
				option?.[2] === "=" ||
				namesTest.exec(words[index - 1] ?? "")?.[2] === "";
			if (/^[\w@+=:,./-]+$/.test(word) && !isName) return word;
			env[`TEST_REPEAT_ARG_${index}`] = word;
			return `"$$TEST_REPEAT_ARG_${index}"`;
		})
		.join(" ");
}

async function runTests(side: Side, words: string[], log: string) {
	const report = `${log}.json`;
	const status = await run(
		"make",
		[
			"-f",
			makefile,
			"test-focused",
			`PACKAGE=${process.env.PACKAGE}`,
			`ARGS=${focusedArguments(words)} --silent=false --reporter=default --reporter=json --outputFile.json=${report}`,
		],
		side.checkout,
		log,
	);
	const text = existsSync(report) ? readFileSync(report, "utf8") : undefined;
	rmSync(report, { force: true });
	return classifyRun(text, status, testNamePattern(words));
}

/** The tests of the first run, which every later run on either side must repeat. */
let expected: string | undefined;

function record(side: Side, outcome: Outcome, log: string) {
	const label = `${side.name} run ${side.runs + 1}`;
	if (outcome.kind === "invalid")
		throw new Error(`${label}: ${outcome.reason}; see ${log}`);
	const tests = [...outcome.tests].sort().join("\n  ");
	expected ??= tests;
	if (tests !== expected)
		throw new Error(
			`${label} ran other tests than the first run; see ${log}\nFirst run:\n  ${expected}\nThis run:\n  ${tests}`,
		);
	console.log(`${label} ${outcome.kind} (tests: ${outcome.tests.length})`);
	side.runs++;
	if (outcome.kind === "failed")
		side.failed.push({ log, failures: outcome.failures });
	else rmSync(log);
}

function summarize({ name, runs, failed }: Side) {
	if (runs === 0) return;
	const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;
	const bound = percent(wilsonLowerBound(failed.length, runs));
	console.log(
		`\n${name}: ${failed.length} of ${runs} runs failed (${percent(failed.length / runs)}; Wilson 95% lower bound ${bound})`,
	);
	for (const group of groupFailures(failed))
		console.log(
			`  ${group.runs}x ${group.test}\n     ${group.error}\n     ${group.log}`,
		);
}

async function repeat(sides: Side[], runs: number, logs: string) {
	const words = splitArguments(process.env.ARGS ?? "").filter(
		(word) => !/^--silent(=|$)/.test(word),
	);
	try {
		for (let round = 1; round <= runs; round++) {
			for (const side of sides) {
				const log = join(logs, `${side.name}-${round}.log`);
				record(side, await runTests(side, words, log), log);
			}
		}
	} finally {
		for (const side of sides) summarize(side);
	}
	const [current, base] = sides
		.map((side) => ({ failed: side.failed.length, runs: side.runs }))
		.reverse();
	return verdict(current, base);
}

async function main(logs: string) {
	const runs = count("RUNS");
	if (runs === 0) throw new Error("RUNS must be at least 1");
	const burnerCount = count("BURNERS", "0");
	const ref = process.env.BASE;
	const commit = ref && resolveCommit(ref);
	const side = (name: string, checkout: string): Side => ({
		name,
		checkout,
		runs: 0,
		failed: [],
	});
	const sides = [side("current", root)];
	let checkout: string | undefined;
	let burners: ReturnType<typeof startBurners> = [];
	try {
		if (commit) {
			const cache = join(
				process.env.XDG_CACHE_HOME || join(homedir(), ".cache"),
				"wallpaperdb",
			);
			mkdirSync(cache, { recursive: true });
			// The cache directory shares pnpm's filesystem, so installing links files instead of copying.
			checkout = mkdtempSync(join(cache, "test-repeat-"));
			env.MISE_TRUSTED_CONFIG_PATHS = [
				process.env.MISE_TRUSTED_CONFIG_PATHS,
				checkout,
			]
				.filter(Boolean)
				.join(":");
			console.log(`Preparing BASE ${ref} (${commit.slice(0, 9)})`);
			await checkOut(commit, checkout, join(logs, "prepare-base.log"));
			sides.unshift(side("base", checkout));
		}
		burners = startBurners(burnerCount);
		return await repeat(sides, runs, logs);
	} finally {
		for (const burner of burners) burner.kill("SIGKILL");
		if (checkout) rmSync(checkout, { recursive: true, force: true });
	}
}

for (const [signal, exitCode] of [
	["SIGHUP", 129],
	["SIGINT", 130],
	["SIGTERM", 143],
] as const)
	process.on(signal, () => interruption.abort(new Interrupted(exitCode)));
// A closed pipe, as in `make test-repeat | head`, must not skip the cleanup.
for (const stream of [process.stdout, process.stderr])
	stream.on("error", () => interruption.abort(new Interrupted(141)));

const logs = mkdtempSync(join(tmpdir(), "test-repeat-"));
try {
	const { result, reason } = await main(logs);
	console.log(`\n${result}: ${reason}`);
	process.exitCode = result === "PASSED" || result === "PROVEN" ? 0 : 1;
} catch (error) {
	if (error instanceof Interrupted) {
		console.error("\nInterrupted");
		process.exitCode = error.exitCode;
	} else {
		console.error(`\nINVALID: ${errorMessage(error)}`);
		process.exitCode = 2;
	}
} finally {
	if (readdirSync(logs).length === 0) rmdirSync(logs);
}
