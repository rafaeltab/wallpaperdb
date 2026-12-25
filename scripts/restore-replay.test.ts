import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test } from "vitest";
import { commandTests } from "./test-tags.ts";

const unowned = '{"unowned":["wallpapers/a"]}\n';

/** Runs the real recipes with a Docker that records each call and fails the one that matches. */
function restoreStack({ ingress = "", failing = "never" } = {}) {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-restore-"));
	const calls = join(root, "calls");
	const report = join(root, "reports/unowned.json");
	writeFileSync(calls, "");
	writeFileSync(
		join(root, "docker"),
		`#!/bin/sh
echo "$*" >> '${calls}'
case "$*" in
  *'${failing}'*) exit 1 ;;
  *'quiet caddy') printf '%s' '${ingress}' ;;
  *'cat /tmp/unowned-files.json') printf '%s' '${unowned}' ;;
  *'cat > /tmp/purge-files.json') cat >> '${calls}' ;;
esac
`,
		{ mode: 0o755 },
	);
	return {
		report,
		calls: () => readFileSync(calls, "utf8"),
		run: (...args: string[]) =>
			spawnSync(
				"make",
				["--no-print-directory", ...args, `REPORT=${report}`, "SHELL=/bin/sh"],
				{
					encoding: "utf8",
					timeout: 15_000,
					env: {
						...process.env,
						PATH: `${root}${delimiter}${process.env.PATH}`,
						MAKEFLAGS: "",
						MFLAGS: "",
						MAKELEVEL: "0",
					},
				},
			),
	};
}
const replay = ["restore-replay", "RESTORED_TO=2026-01-31T04:00:00Z"];

test(
	"restore-replay erases Users again, then reconciles files, then frees their disk space",
	commandTests,
	() => {
		const stack = restoreStack();
		const result = stack.run(...replay);
		expect(result.status, result.stderr).toBe(0);
		expect(stack.calls()).toMatch(
			/erasure:operator replay --restored-to 2026-01-31T04:00:00Z\n.* reconcile --report .*\n.*cat .*\n.*maintain\.sh seaweedfs-maintenance vacuum\n$/,
		);
		expect(readFileSync(stack.report, "utf8")).toBe(unowned);
		expect(statSync(stack.report).mode & 0o077).toBe(0);
	},
);

test(
	"restore-replay needs a restore time and a closed ingress",
	commandTests,
	() => {
		const unnamed = restoreStack();
		expect(unnamed.run("restore-replay").stderr).toContain("RESTORED_TO");
		expect(unnamed.calls()).toBe("");
		const open = restoreStack({ ingress: "container" });
		const result = open.run(...replay);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("Stop Caddy first");
		expect(open.calls()).not.toContain("operator");
	},
);

for (const failing of [
	"quiet caddy",
	"erasure:operator",
	"reconcile",
	"cat /tmp",
	"vacuum",
])
	test(`restore-replay stops when "${failing}" fails`, commandTests, () => {
		const stack = restoreStack({ failing });
		const result = stack.run(...replay);
		expect(result.status).not.toBe(0);
		expect(result.stdout).not.toContain("complete");
		expect(stack.calls().trimEnd().split("\n").at(-1)).toContain(failing);
	});

test(
	"restore-purge-unowned passes on the report it was given",
	commandTests,
	() => {
		const stack = restoreStack();
		expect(stack.run("restore-purge-unowned").status).not.toBe(0);
		expect(stack.calls()).toBe("");
		expect(existsSync(stack.report)).toBe(false);
		expect(stack.run(...replay).status).toBe(0);
		expect(stack.run("restore-purge-unowned").status).toBe(0);
		expect(stack.calls()).toMatch(
			/\{"unowned":\["wallpapers\/a"\]\}\n.*purge-unowned --report \/tmp\/purge-files\.json\n.* vacuum\n$/,
		);
	},
);
