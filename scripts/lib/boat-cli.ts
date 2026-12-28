import {
	type ChildProcess,
	spawn,
	spawnSync,
	type SpawnSyncOptions,
} from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { parseEnv } from "node:util";
import { resolveSecretEnvPath } from "./user-secrets.ts";

export const killTimeoutSeconds = 30;
const endSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

// Shorter values are settings, not secrets.
function withoutSecrets(text: string) {
	const path = resolveSecretEnvPath();
	if (!existsSync(path)) return text;
	const file = readFileSync(path, "utf8");
	// The raw values cover what parseEnv takes for a comment, such as the end of a#b.
	const raw = file.split("\n").map((line) => line.replace(/^[^=]*=/, ""));
	return Object.values(parseEnv(file))
		.flatMap((value) => value?.split("\n") ?? [])
		.concat(raw)
		.map((value) => value.trim())
		.filter((value) => value.length >= 6)
		.sort((a, b) => b.length - a.length)
		.reduce((clean, value) => clean.replaceAll(value, "[secret]"), text);
}

export class BoatError extends Error {
	readonly exitCode: number;
	constructor(message: string, exitCode = 1) {
		super(withoutSecrets(message));
		this.exitCode = exitCode;
	}
}

export function capture(
	command: string,
	args: string[],
	options: SpawnSyncOptions = {},
) {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	if (
		result.error &&
		"code" in result.error &&
		result.error.code === "ETIMEDOUT"
	)
		throw new BoatError(
			`${command} ${args[0]} did not answer within ${Number(options.timeout) / 1000}s. Check boat status, then try again.`,
		);
	if (result.error) throw new BoatError(`${command}: ${result.error.message}`);
	return {
		status: result.status ?? 1,
		stdout: String(result.stdout ?? ""),
		stderr: String(result.stderr ?? ""),
	};
}

export function printed(result: { stdout: string; stderr: string }) {
	return [result.stdout, result.stderr]
		.map((text) => text.trim())
		.filter(Boolean)
		.join("\n");
}

export function check(
	command: string,
	args: string[],
	options: SpawnSyncOptions = {},
) {
	const result = capture(command, args, options);
	if (result.status !== 0)
		throw new BoatError(
			`${command} ${args[0]} failed (${result.status}): ${printed(result)}`,
		);
	return result.stdout;
}

export function jsonLines(text: string): Record<string, unknown>[] {
	return text.split("\n").flatMap((line) => {
		try {
			const value = JSON.parse(line);
			return value && typeof value === "object" ? [value] : [];
		} catch {
			return [];
		}
	});
}

/**
 * Runs a long boat command, handing on each JSON line as it arrives. boat gets
 * its own process group, because a Ctrl-C that reached it could end it before it
 * reports what it started. Instead `interrupt` ends the work; it returns false
 * while there is nothing to end yet, and is then asked again after the next line.
 */
export function stream(
	args: string[],
	onLine: (line: Record<string, unknown>) => void,
	interrupt: (child: ChildProcess) => boolean,
	timeout?: number,
) {
	return new Promise<{ status: number; interrupted?: number }>(
		(resolve, reject) => {
			const child = spawn("boat", args, {
				detached: true,
				stdio: ["ignore", "pipe", "inherit"],
				timeout,
			});
			let interrupted: number | undefined;
			let handled = false;
			const onSignal = (signal: (typeof endSignals)[number]) => {
				if (interrupted !== undefined) return;
				interrupted = 128 + constants.signals[signal];
				handled = interrupt(child);
				setTimeout(killTimeoutSeconds * 1000, undefined, { ref: false }).then(
					() => child.kill(),
				);
			};
			for (const signal of endSignals) process.on(signal, onSignal);
			createInterface({ input: child.stdout }).on("line", (text) => {
				for (const line of jsonLines(text)) onLine(line);
				if (interrupted !== undefined && !handled) handled = interrupt(child);
			});
			child.on("error", (error) =>
				reject(new BoatError(`boat: ${error.message}`)),
			);
			child.on("close", (status) => {
				for (const signal of endSignals) process.off(signal, onSignal);
				resolve({ status: status ?? 1, interrupted });
			});
		},
	);
}
