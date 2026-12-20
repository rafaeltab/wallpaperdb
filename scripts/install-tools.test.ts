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
import { expect, test } from "vitest";
import { serviceCompositionTests } from "./test-tags.ts";

const unlockedTool = '[tools]\njq = "1.8.2"\n';

function installTools(projectTools: string, outsideConfig: string) {
	const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-install-tools-"));
	try {
		const home = join(directory, "home");
		const system = join(directory, "system");
		const checkout = join(home, "checkout");
		mkdirSync(join(checkout, "scripts"), { recursive: true });
		mkdirSync(join(home, ".config/mise"), { recursive: true });
		mkdirSync(system);
		copyFileSync(
			"scripts/install-tools.sh",
			join(checkout, "scripts/install-tools.sh"),
		);
		writeFileSync(
			join(checkout, "mise.toml"),
			`[settings]\nlockfile = true\n\n${projectTools}`,
		);
		writeFileSync(join(checkout, "mise.lock"), "");
		for (const path of [
			join(home, ".config/mise/config.toml"),
			join(home, "mise.toml"),
			join(system, "config.toml"),
		]) {
			writeFileSync(path, outsideConfig);
		}
		const env: NodeJS.ProcessEnv = {
			PATH: process.env.PATH,
			HOME: home,
			XDG_CONFIG_HOME: join(home, ".config"),
			MISE_SYSTEM_DIR: system,
			MISE_STATE_DIR: join(directory, "state"),
			MISE_TRUSTED_CONFIG_PATHS: home,
			MISE_LOCKED: "true",
			MISE_AUTO_INSTALL: "false",
		};
		return spawnSync("/bin/sh", ["scripts/install-tools.sh"], {
			cwd: checkout,
			encoding: "utf8",
			env,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test(
	"tool installation ignores tools from global, system and parent mise configs",
	serviceCompositionTests,
	() => {
		const result = installTools("[tools]\n", unlockedTool);
		expect(result.status, result.stdout + result.stderr).toBe(0);
	},
);

test(
	"tool installation still requires the project's tools in mise.lock",
	serviceCompositionTests,
	() => {
		const result = installTools(unlockedTool, "[tools]\n");
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/jq@1\.8\.2 is not in the lockfile/);
	},
);
