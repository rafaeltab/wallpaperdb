import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// TESTING_GLOSSARY.md classification; the script runs in its shell against a controlled nats CLI.
const functionalDetailTests = {
	tags: [
		"scope/detail",
		"boundary/unit",
		"type/functional",
		"technique/example-based",
	],
};

const temporaryDirectories: string[] = [];
afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

const day = 24 * 60 * 60 * 1_000_000_000;

/** Runs the setup against a broker that has these streams, each with its max age in nanoseconds. */
function setupStreams(existing: Record<string, number> = {}) {
	const directory = mkdtempSync(join(tmpdir(), "profile-stream-setup-"));
	temporaryDirectories.push(directory);
	const callsFile = join(directory, "calls.jsonl");
	writeFileSync(
		join(directory, "nats"),
		`#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(process.env.STREAM_SETUP_CALLS, JSON.stringify(args) + '\\n');
if (args[0] === 'stream' && args[1] === 'info') {
  const maxAge = JSON.parse(process.env.EXISTING_STREAMS)[args[2]];
  if (maxAge === undefined) process.exit(1);
  console.log(JSON.stringify({ config: { name: args[2], max_age: maxAge } }));
}
`,
		{ mode: 0o755 },
	);
	const { status, stderr } = spawnSync(
		"sh",
		[fileURLToPath(new URL("./setup-streams.sh", import.meta.url))],
		{
			env: {
				...process.env,
				PATH: `${directory}:${process.env.PATH}`,
				NATS_SERVER: "nats://test-streams:4222",
				STREAM_SETUP_CALLS: callsFile,
				EXISTING_STREAMS: JSON.stringify(existing),
			},
			encoding: "utf8",
		},
	);
	const calls = readFileSync(callsFile, "utf8")
		.trim()
		.split("\n")
		.map((line): string[] => JSON.parse(line));
	const change = (name: string) =>
		calls.find((args) => args[1] !== "info" && args[2] === name);
	return { status, stderr, calls, change };
}

const domainStreams = ["WALLPAPER", "PROFILE", "ASSET"];
const unlimited = { WALLPAPER: 0, PROFILE: 0, ASSET: 0 };

// classification/uncertain: detail/unit — runs a real sh process over temp files; scripts/ tags this pattern service-composition/integration.
describe("Event stream setup", functionalDetailTests, () => {
	it("limits existing events to seven days in place", () => {
		const { status, calls, change } = setupStreams(unlimited);
		expect(status).toBe(0);
		for (const name of domainStreams)
			expect(change(name)).toEqual(
				expect.arrayContaining(["edit", "--max-age=7d", "--force"]),
			);
		expect(calls.every((args) => ["info", "edit"].includes(args[1]))).toBe(
			true,
		);
	});

	it.each(
		domainStreams.flatMap((name) =>
			[7, 365].map((days) => [name, days] as const),
		),
	)("keeps a %s limit of %i days while applying the subjects", (name, days) => {
		const { status, change } = setupStreams({
			...unlimited,
			[name]: days * day,
		});
		expect(status).toBe(0);
		expect(change(name)).toEqual(
			expect.arrayContaining(["edit", "--subjects", "--force"]),
		);
		expect(change(name)?.join(" ")).not.toContain("--max-age");
	});

	it.each(domainStreams)(
		"refuses a shorter %s limit without changing it",
		(name) => {
			const { status, stderr, change } = setupStreams({
				...unlimited,
				[name]: 7 * day - 1,
			});
			expect(status).toBe(1);
			expect(stderr).toContain(`${name} keeps events for less than 7 days`);
			expect(change(name)).toBeUndefined();
		},
	);

	it("creates streams that expire events only by age", () => {
		const { status, change } = setupStreams();
		expect(status).toBe(0);
		for (const name of domainStreams)
			expect(change(name)).toEqual(
				expect.arrayContaining([
					"add",
					"--max-age=7d",
					"--max-msgs=-1",
					"--max-bytes=-1",
				]),
			);
		// Asset's protected command subjects belong to its own broker account.
		expect(change("ASSET")).toContain(
			"asset.analysis-input.>,asset.capabilities",
		);
	});
});
