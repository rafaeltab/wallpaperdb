import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	mkdirSync,
	copyFileSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { resolve } from "node:path";
import { serviceCompositionTests, functionalDetailTests } from "./test-tags.ts";

test.each([
	["an early return", "return", false],
	["an early return with a legacy block", "return", true],
	["a later environment override", "unset WALLPAPERDB_TEST_MISE", false],
] as const)(
	"shell startup loads mise with %s",
	serviceCompositionTests,
	(_scenario, existingCommand, hasLegacyBlock) => {
		const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-zsh-"));
		try {
			const worktree = join(
				directory,
				".t3/worktrees/wallpaperdb/new-worktree",
			);
			const bin = join(directory, "bin");
			mkdirSync(worktree, { recursive: true });
			mkdirSync(bin);
			writeFileSync(
				join(bin, "mise"),
				"#!/bin/sh\n[ \"$*\" = 'env -s zsh' ] || exit 1\nprintf '%s\\n' 'export WALLPAPERDB_TEST_MISE=loaded'\n",
				{ mode: 0o755 },
			);
			const startupFile = join(directory, ".zshenv");
			const existingSettings = `export EXISTING_SETTING=1\n${existingCommand}\n`;
			const legacyBlock =
				"# WallpaperDB mise environment for T3 worktrees\nexport WALLPAPERDB_TEST_MISE=stale\n# End WallpaperDB mise environment\n";
			writeFileSync(
				startupFile,
				existingSettings + (hasLegacyBlock ? legacyBlock : ""),
			);
			const env = {
				HOME: directory,
				ZDOTDIR: directory,
				PATH: `${bin}:/usr/bin:/bin`,
			};
			const install = () =>
				spawnSync("/bin/sh", ["scripts/setup-mise-zsh.sh"], {
					encoding: "utf8",
					env,
				});
			const startup = (cwd: string) =>
				spawnSync(
					"/bin/sh",
					[
						"-c",
						'. "$ZDOTDIR/.zshenv"; printf "%s:%s" "$EXISTING_SETTING" "$WALLPAPERDB_TEST_MISE"',
					],
					{
						cwd,
						encoding: "utf8",
						env,
					},
				);

			const first = install();
			expect(first.stderr).toBe("");
			expect(first.status).toBe(0);
			const installed = readFileSync(startupFile, "utf8");
			expect(installed).toContain(existingSettings);
			expect(installed).not.toContain(legacyBlock);
			expect(startup(worktree).stdout).toBe("1:loaded");
			expect(startup(directory).stdout).toBe("1:");

			const second = install();
			expect(second.status).toBe(0);
			expect(readFileSync(startupFile, "utf8")).toBe(installed);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

for (const target of ["build", "install"]) {
	test(
		`Make ${target} explains how to install a missing tool manager`,
		serviceCompositionTests,
		() => {
			const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-toolchain-"));
			try {
				mkdirSync(join(directory, "scripts"));
				copyFileSync("Makefile", join(directory, "Makefile"));
				copyFileSync(
					"scripts/mise-shell.sh",
					join(directory, "scripts/mise-shell.sh"),
				);
				// The fixture deliberately supplies no mise binary.
				mkdirSync(join(directory, "bin"));
				writeFileSync(
					join(directory, "bin", "sh"),
					'#!/bin/sh\nexec /bin/sh "$@"\n',
					{ mode: 0o755 },
				);
				const result = spawnSync("/usr/bin/make", [target, "PACKAGE=scripts"], {
					cwd: directory,
					encoding: "utf8",
					env: {
						...process.env,
						PATH: join(directory, "bin"),
						MAKEFLAGS: "",
						MFLAGS: "",
					},
				});
				expect(result.status).not.toBe(0);
				expect(result.stderr).toMatch(
					/https:\/\/mise\.jdx\.dev\/getting-started\.html/,
				);
				expect(result.stderr).toMatch(/make install/);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);
}

test(
	"setup rejects a package-manager pin that disagrees with mise",
	serviceCompositionTests,
	() => {
		const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-toolchain-"));
		try {
			writeFileSync(
				join(directory, "package.json"),
				JSON.stringify({ packageManager: "pnpm@1.0.0" }),
			);
			copyFileSync("mise.toml", join(directory, "mise.toml"));
			const result = spawnSync(
				process.execPath,
				[resolve("scripts/toolchain.ts")],
				{
					cwd: directory,
					encoding: "utf8",
					env: { ...process.env, MISE_TRUSTED_CONFIG_PATHS: directory },
				},
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/packageManager.*pnpm@10.18.3/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"CI installs the locked project tools instead of selecting separate Node and pnpm versions",
	functionalDetailTests,
	() => {
		for (const workflow of ["ci.yml", "e2e.yml"]) {
			const source = readFileSync(`.github/workflows/${workflow}`, "utf8");
			expect(source).not.toMatch(
				/uses: (?:actions\/setup-node|pnpm\/action-setup)@/,
			);
			const jobs = source
				.slice(source.indexOf("\njobs:\n"))
				.split(/^ {2}(?=[\w-]+:\n)/m)
				.filter((job) => job.includes("runs-on:"))
				// Change detection runs no project tools.
				.filter((job) => !job.includes("uses: dorny/paths-filter@"));
			expect(jobs.length > 0).toBeTruthy();
			for (const job of jobs) {
				expect(job).toMatch(/uses: jdx\/mise-action@/);
				expect(job).toMatch(/install_args: --locked/);
				expect(job).toMatch(/run: make toolchain/);
			}
		}
	},
);

for (const [version, diagnostic] of [
	["99.0.0", /gh selected.*expected 2.103.0/],
	["2.103.0", /gh resolved outside the managed toolchain/],
]) {
	test(
		`tool verification rejects an unowned gh executable reporting ${version}`,
		serviceCompositionTests,
		() => {
			const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-toolchain-"));
			try {
				for (const file of ["mise.toml", "mise.lock", "package.json"])
					copyFileSync(file, join(directory, file));
				mkdirSync(join(directory, "bin"));
				writeFileSync(
					join(directory, "bin/gh"),
					`#!/bin/sh\necho 'gh version ${version}'\n`,
					{ mode: 0o755 },
				);
				const result = spawnSync(
					process.execPath,
					[resolve("scripts/toolchain.ts")],
					{
						cwd: directory,
						encoding: "utf8",
						env: {
							...process.env,
							PATH: `${directory}/bin:${process.env.PATH}`,
							MISE_TRUSTED_CONFIG_PATHS: directory,
						},
					},
				);
				expect(result.status).not.toBe(0);
				expect(result.stderr).toMatch(diagnostic);
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);
}

test(
	"setup rejects a container Node version that disagrees with mise",
	serviceCompositionTests,
	() => {
		const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-toolchain-"));
		try {
			copyFileSync("package.json", join(directory, "package.json"));
			copyFileSync("mise.toml", join(directory, "mise.toml"));
			mkdirSync(join(directory, "apps/example"), { recursive: true });
			writeFileSync(
				join(directory, "apps/example/Dockerfile"),
				"FROM node:20-alpine\n",
			);
			const result = spawnSync(
				process.execPath,
				[resolve("scripts/toolchain.ts"), "--pins"],
				{
					cwd: directory,
					encoding: "utf8",
					env: { ...process.env, MISE_TRUSTED_CONFIG_PATHS: directory },
				},
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/Dockerfile.*Node.*22.22.3/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"Make rejects a local override instead of silently changing project tools",
	serviceCompositionTests,
	() => {
		const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-toolchain-"));
		try {
			mkdirSync(join(directory, "scripts/lib"), { recursive: true });
			for (const file of [
				"Makefile",
				"mise.toml",
				"mise.lock",
				"package.json",
				"scripts/mise-shell.sh",
				"scripts/toolchain.ts",
				"scripts/lib/errors.ts",
			]) {
				copyFileSync(file, join(directory, file));
			}
			writeFileSync(
				join(directory, "mise.local.toml"),
				'[tools]\nnode = "22.22.3"\n',
			);
			const result = spawnSync("make", ["build", "PACKAGE=root"], {
				cwd: directory,
				encoding: "utf8",
				env: {
					...process.env,
					MAKEFLAGS: "",
					MFLAGS: "",
					MISE_TRUSTED_CONFIG_PATHS: directory,
				},
			});
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/node.*this checkout's mise.toml/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"Docker builds discover the managed plugin with an explicit host configuration",
	serviceCompositionTests,
	() => {
		const directory = mkdtempSync(join(tmpdir(), "wallpaperdb-docker-config-"));
		try {
			mkdirSync(join(directory, "cli-plugins"));
			const config =
				'{"auths":{"example.test":{"auth":"fixture"}},"currentContext":"default"}';
			writeFileSync(join(directory, "config.json"), config);
			writeFileSync(
				join(directory, "cli-plugins/docker-buildx"),
				'#!/bin/sh\nif [ "$1" = docker-cli-plugin-metadata ]; then\n  echo \'{"SchemaVersion":"0.1.0","Vendor":"fixture","Version":"0.16.0","ShortDescription":"fixture"}\'\nelse\n  echo HOST_PLUGIN_SELECTED\nfi\n',
				{ mode: 0o755 },
			);
			const result = spawnSync(
				"docker",
				["--config", directory, "buildx", "version"],
				{ encoding: "utf8" },
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toMatch(/github.com\/docker\/buildx v0.37.1/);
			expect(readFileSync(join(directory, "config.json"), "utf8")).toBe(config);
			const compose = spawnSync(
				"docker",
				["--config", directory, "compose", "-f", "-", "config", "--services"],
				{
					encoding: "utf8",
					input: "services:\n  command-forwarding:\n    image: alpine:3\n",
				},
			);
			expect(compose.status, compose.stderr).toBe(0);
			expect(compose.stdout.trim()).toBe("command-forwarding");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test(
	"Asset integration retains invocation tool trust through Make and strict Turbo",
	serviceCompositionTests,
	() => {
		const directory = mkdtempSync(
			join(tmpdir(), "wallpaperdb-turbo-toolchain-"),
		);
		try {
			const home = join(directory, "home");
			const checkout = join(directory, "checkout");
			mkdirSync(join(home, ".local/share/mise"), { recursive: true });
			// Share public installed binaries, never the user's configuration or trust.
			const installs = dirname(
				dirname(dirname(dirname(realpathSync(process.execPath)))),
			);
			symlinkSync(installs, join(home, ".local/share/mise/installs"));
			mkdirSync(join(checkout, "scripts/toolchain-bin"), { recursive: true });
			for (const name of [
				"Makefile",
				"mise.toml",
				"mise.lock",
				"pnpm-lock.yaml",
				"turbo.json",
				"scripts/mise-shell.sh",
				"scripts/toolchain.ts",
				"scripts/docker-config.ts",
				"scripts/toolchain-bin/docker",
				"scripts/docker-validation.ts",
				"scripts/lib/docker-queue.ts",
				"scripts/lib/errors.ts",
			]) {
				mkdirSync(dirname(join(checkout, name)), { recursive: true });
				copyFileSync(name, join(checkout, name));
			}
			const manifest = JSON.parse(readFileSync("package.json", "utf8"));
			writeFileSync(
				join(checkout, "package.json"),
				JSON.stringify({
					name: "toolchain-fixture",
					private: true,
					packageManager: manifest.packageManager,
				}),
			);
			writeFileSync(
				join(checkout, "pnpm-workspace.yaml"),
				"packages:\n  - packages/*\n",
			);
			for (const name of ["@wallpaperdb/asset", "@wallpaperdb/control"]) {
				const path = join(checkout, "packages", name.split("/")[1]);
				mkdirSync(path, { recursive: true });
				writeFileSync(
					join(path, "package.json"),
					JSON.stringify({
						name,
						scripts: { "test:integration": `node ../../probe.mjs ${name}` },
					}),
				);
			}
			copyFileSync(
				"apps/asset/turbo.json",
				join(checkout, "packages/asset/turbo.json"),
			);
			writeFileSync(
				join(checkout, "compose.yml"),
				"services:\n  toolchain-proof:\n    image: alpine:3\n",
			);
			writeFileSync(
				join(checkout, "probe.mjs"),
				`import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
assert.equal(process.env.TOOLCHAIN_PRIVATE_SENTINEL, undefined);
assert.equal(process.env.DATABASE_URL, undefined);
const keys = ['MISE_TRUSTED_CONFIG_PATHS', 'MISE_LOCKED', 'MISE_AUTO_INSTALL'];
if (process.argv[2] === '@wallpaperdb/asset') {
  const result = spawnSync('docker', ['compose', '-f', '../../compose.yml', 'config', '--format', 'json'], {
    encoding: 'utf8', timeout: 10000,
    env: Object.fromEntries(['PATH', 'HOME', 'DOCKER_CONFIG', ...keys].map(key => [key, process.env[key]])),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).services['toolchain-proof'].image, 'alpine:3');
  assert.deepEqual(keys.map(key => process.env[key]), [resolve('../..'), 'true', 'false']);
} else {
  assert.deepEqual(keys.map(key => process.env[key]), [undefined, undefined, undefined]);
}
console.log('toolchain boundary passed for ' + process.argv[2]);
`,
			);
			const result = spawnSync(
				"timeout",
				[
					"--kill-after=5",
					"30",
					"make",
					"test-integration",
					`TURBO=${resolve("node_modules/.bin/turbo")}`,
					"TURBO_FLAGS=--filter=@wallpaperdb/asset --filter=@wallpaperdb/control --env-mode=strict",
					// The assertions read successful task logs.
					"COMPACT_OUTPUT=0",
				],
				{
					cwd: checkout,
					encoding: "utf8",
					env: {
						PATH: process.env.PATH,
						HOME: home,
						// Startup may persist trust here. The task's default HOME stays untrusted.
						MISE_STATE_DIR: join(directory, "startup-state"),
						MISE_TRUSTED_CONFIG_PATHS: checkout,
						MISE_LOCKED: "true",
						MISE_AUTO_INSTALL: "false",
						TOOLCHAIN_PRIVATE_SENTINEL: "synthetic-must-not-pass",
						DATABASE_URL: "synthetic-must-not-pass",
						TURBO_TELEMETRY_DISABLED: "1",
						DOCKER_VALIDATION_TIMEOUT: "5",
						// Compose config needs no daemon; use an isolated fixture queue.
						DOCKER_VALIDATION_LOCK_FILE: join(directory, "docker.lock"),
					},
				},
			);
			expect(result.status, result.stdout + result.stderr).toBe(0);
			expect(result.stdout).toMatch(
				/toolchain boundary passed for @wallpaperdb\/asset/,
			);
			expect(result.stdout).toMatch(
				/toolchain boundary passed for @wallpaperdb\/control/,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
