import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { acquireMutationLock } from "../src/lib/mutation-lock.ts";

let directory: string;
let lockFile: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "mutation-lock-"));
	lockFile = join(directory, "docker.lock");
	vi.stubEnv("DOCKER_VALIDATION_LOCK_FILE", lockFile);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

test("holds the Docker lock until the owning run releases it", async () => {
	const signal = new AbortController().signal;
	const release = await acquireMutationLock(1000, signal);
	try {
		await expect(acquireMutationLock(50, signal)).rejects.toThrow(
			"Docker host lock acquisition failed (75)",
		);
	} finally {
		release();
	}
	const releaseNext = await acquireMutationLock(1000, signal);
	releaseNext();
});

test("aborting a waiter leaves the owner holding the lock", async () => {
	const owner = new AbortController();
	const release = await acquireMutationLock(1000, owner.signal);
	try {
		const waiter = new AbortController();
		const waiting = acquireMutationLock(1000, waiter.signal);
		waiter.abort();
		await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
		await expect(acquireMutationLock(50, owner.signal)).rejects.toThrow(
			"Docker host lock acquisition failed (75)",
		);
	} finally {
		release();
	}
});

test("refuses a lock file that already contains data", async () => {
	writeFileSync(lockFile, "existing data", { mode: 0o600 });
	await expect(
		acquireMutationLock(1000, new AbortController().signal),
	).rejects.toThrow("Unsafe Docker host lock target");
});
