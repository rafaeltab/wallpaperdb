import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { serviceCompositionTests } from "./test-tags.ts";

const noTools = "[tools]\n";
const unlockedJq = '[tools]\njq = "1.8.2"\n';

type Fixture = {
	projectConfig: string;
	lockfile: string;
	globalConfig?: string;
	systemConfig?: string;
	parentConfig?: string;
};

function projectMise(fixture: Fixture, ...args: string[]) {
	const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-project-mise-"));
	try {
		const home = join(directory, "home");
		const system = join(directory, "system");
		const checkout = join(home, "checkout");
		mkdirSync(join(checkout, "scripts"), { recursive: true });
		mkdirSync(join(home, ".config/mise"), { recursive: true });
		mkdirSync(system);
		copyFileSync(
			"scripts/project-mise.sh",
			join(checkout, "scripts/project-mise.sh"),
		);
		writeFileSync(join(checkout, "mise.toml"), fixture.projectConfig);
		writeFileSync(join(checkout, "mise.lock"), fixture.lockfile);
		const outside = [
			[join(home, ".config/mise/config.toml"), fixture.globalConfig],
			[join(system, "config.toml"), fixture.systemConfig],
			[join(home, "mise.toml"), fixture.parentConfig],
		] as const;
		for (const [path, config] of outside) {
			if (config !== undefined) writeFileSync(path, config);
		}
		return spawnSync("/bin/sh", ["scripts/project-mise.sh", ...args], {
			cwd: checkout,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				HOME: home,
				XDG_CONFIG_HOME: join(home, ".config"),
				MISE_SYSTEM_DIR: system,
				MISE_STATE_DIR: join(directory, "state"),
				MISE_TRUSTED_CONFIG_PATHS: home,
				// A tool mise tries to download fails instead of reaching the network.
				MISE_OFFLINE: "1",
			},
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const lockedProject = { projectConfig: noTools, lockfile: "" };

describe("project mise", serviceCompositionTests, () => {
	test.each([
		["global", { globalConfig: unlockedJq }],
		["system", { systemConfig: unlockedJq }],
		["parent-directory", { parentConfig: unlockedJq }],
	])(
		"locked installation ignores tools from the %s mise config",
		(_source, outside) => {
			const result = projectMise(
				{ ...lockedProject, ...outside },
				"install",
				"--locked",
			);
			expect(result.status, result.stdout + result.stderr).toBe(0);
		},
	);

	test("running a command does not install tools from the global mise config", () => {
		const result = projectMise(
			{ ...lockedProject, globalConfig: unlockedJq },
			"exec",
			"--",
			"true",
		);
		expect(result.status, result.stdout + result.stderr).toBe(0);
	});

	test("locked installation still requires the project's tools in mise.lock", () => {
		const result = projectMise(
			{ projectConfig: unlockedJq, lockfile: "" },
			"install",
			"--locked",
		);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/jq@1\.8\.2 is not in the lockfile/);
	});
});
