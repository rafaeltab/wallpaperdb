import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { expect, test, type TestContext } from "vitest";
import { fileURLToPath } from "node:url";
import { commandTests } from "./test-tags.ts";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const portKeys = [
	"INGRESS_PORT",
	"POSTGRES_HOST_PORT",
	"S3_API_HOST_PORT",
	"NATS_HOST_PORT",
	"REDIS_HOST_PORT",
	"OPENSEARCH_HOST_PORT",
	"OTEL_HTTP_HOST_PORT",
	"OTEL_GRPC_HOST_PORT",
];

function fixture(t: TestContext & object) {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-worktree-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const main = join(root, "main");
	const bin = join(root, "bin");
	mkdirSync(main);
	mkdirSync(bin);
	const dockerLog = join(root, "docker.log");
	writeFileSync(
		join(bin, "docker"),
		`#!${process.execPath}\n` +
			`const fs = require("node:fs");\n` +
			`fs.appendFileSync(process.env.WORKTREE_TEST_DOCKER_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");\n` +
			`console.log("2.22.0");\n`,
		{ mode: 0o755 },
	);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${bin}${delimiter}${process.env.PATH}`,
		XDG_CONFIG_HOME: join(root, "config"),
		WORKTREE_TEST_DOCKER_LOG: dockerLog,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
	for (const key of Object.keys(env)) {
		if (
			key.startsWith("GIT_") &&
			!["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"].includes(key)
		) {
			delete env[key];
		}
	}
	for (const key of ["COMPOSE_PROJECT_NAME", ...portKeys]) delete env[key];

	function git(cwd: string, ...args: string[]) {
		return execFileSync("git", args, {
			cwd,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	}
	git(main, "init", "--initial-branch=main");
	git(
		main,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--allow-empty",
		"-m",
		"Initial commit",
	);

	function addWorktree(name: string, branch = name) {
		const path = join(root, name);
		git(main, "worktree", "add", "-b", branch, path);
		return path;
	}

	function prepare(cwd: string) {
		mkdirSync(join(cwd, "infra"), { recursive: true });
		copyFileSync(
			join(repoRoot, "infra/.env.example"),
			join(cwd, "infra/.env.example"),
		);
		for (const name of ["docker-compose.yml", "docker-compose.apps.yml"]) {
			writeFileSync(join(cwd, "infra", name), "services: {}\n");
		}
	}

	function run(script: string, cwd: string, ...args: string[]) {
		const result = spawnSync(
			process.execPath,
			[join(repoRoot, "scripts", script), ...args],
			{
				cwd,
				env,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		expect(result.status, result.stderr).toBe(0);
		return result.stdout + result.stderr;
	}

	return { main, addWorktree, env, git, prepare, run, dockerLog };
}

function readValues(path: string) {
	return Object.fromEntries(
		readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => /^[A-Z0-9_]+=/.test(line))
			.map((line) => {
				const index = line.indexOf("=");
				return [line.slice(0, index), line.slice(index + 1)];
			}),
	);
}

function assertGenerated(cwd: string, projectName: string, slot: number) {
	const worktree = readValues(join(cwd, ".worktree"));
	const infra = readValues(join(cwd, "infra/.env"));
	expect(worktree.COMPOSE_PROJECT_NAME).toBe(projectName);
	expect(infra.COMPOSE_PROJECT_NAME).toBe(projectName);
	expect(worktree.WORKTREE_SLOT).toBe(String(slot));
	for (const [offset, key] of portKeys.entries()) {
		const expected = String(8000 + slot * 10 + offset);
		expect(worktree[key]).toBe(expected);
		expect(infra[key]).toBe(expected);
	}
	return readFileSync(join(cwd, ".worktree"), "utf8");
}

test(
	"setup keeps the administrative worktree identity and ports across HEAD changes",
	commandTests,
	(t) => {
		const { main, addWorktree, git, prepare, run } = fixture(t);
		const worktree = addWorktree("t3-3e761aad", "feature/original");
		prepare(worktree);
		const gitDir = resolve(worktree, git(worktree, "rev-parse", "--git-dir"));
		expect(basename(gitDir)).toBe("t3-3e761aad");
		writeFileSync(join(gitDir, "worktree-slot"), "29");
		run("setup-worktree.ts", worktree);
		const generated = assertGenerated(worktree, "wallpaperdb-t3-3e761aad", 29);
		const changes = [
			[],
			["switch", "-c", "feature/switched"],
			["branch", "-m", "feature/renamed"],
			["switch", "--detach", git(main, "rev-parse", "HEAD")],
		];
		for (const args of changes) {
			if (args.length) git(worktree, ...args);
			run("setup-worktree.ts", worktree);
			expect(assertGenerated(worktree, "wallpaperdb-t3-3e761aad", 29)).toBe(
				generated,
			);
		}
	},
);

test(
	"setup allocates distinct projects and slots to detached worktrees at the same commit",
	commandTests,
	(t) => {
		const { main, addWorktree, git, prepare, run } = fixture(t);
		const first = addWorktree("first/shared", "first-branch");
		const second = addWorktree("second/shared", "second-branch");
		for (const [index, cwd] of [first, second].entries()) {
			prepare(cwd);
			git(cwd, "switch", "--detach", git(main, "rev-parse", "HEAD"));
			const output = run("setup-worktree.ts", cwd);
			expect(output).not.toMatch(/Slug collision/);
			assertGenerated(
				cwd,
				index === 0 ? "wallpaperdb-shared" : "wallpaperdb-shared1",
				index + 1,
			);
		}
		const output = run("setup-worktree.ts", first);
		expect(output).not.toMatch(/Slug collision/);
		assertGenerated(first, "wallpaperdb-shared", 1);
	},
);

test(
	"setup preserves the main checkout project, slot zero, and ports across branch changes",
	commandTests,
	(t) => {
		const { main, git, prepare, run } = fixture(t);
		prepare(main);
		run("setup-worktree.ts", main);
		const generated = assertGenerated(main, "wallpaperdb", 0);
		git(main, "switch", "-c", "other-branch");
		run("setup-worktree.ts", main);
		expect(assertGenerated(main, "wallpaperdb", 0)).toBe(generated);
	},
);

test(
	"setup gives a checkout the slot it is told to mirror",
	commandTests,
	(t) => {
		const { main, env, prepare, run } = fixture(t);
		prepare(main);
		env.WALLPAPERDB_WORKTREE_SLOT = "7";
		run("setup-worktree.ts", main);
		assertGenerated(main, "wallpaperdb", 7);
	},
);

test(
	"setup preserves Docker-safe normalization, fallback, and the 63-character limit",
	commandTests,
	(t) => {
		const { addWorktree, prepare, run } = fixture(t);
		const cases = [
			["--MiXeD__Worktree!!--", "wallpaperdb-mixedworktree"],
			["___", "wallpaperdb-worktree"],
			["L".repeat(80), `wallpaperdb-${"l".repeat(51)}`],
		];
		for (const [index, [name, expected]] of cases.entries()) {
			const cwd = addWorktree(name, `branch-${index}`);
			prepare(cwd);
			run("setup-worktree.ts", cwd);
			assertGenerated(cwd, expected, index + 1);
			expect(expected).toMatch(/^[a-z0-9][a-z0-9-]*$/);
			expect(expected.length <= 63).toBeTruthy();
		}
	},
);

test(
	"collision diagnostics use administrative identities even when HEAD is missing",
	commandTests,
	(t) => {
		const { addWorktree, git, prepare, run } = fixture(t);
		const first = addWorktree("Feature_ID", "unrelated-first-branch");
		const second = addWorktree("FeatureID", "unrelated-second-branch");
		prepare(first);
		prepare(second);
		run("setup-worktree.ts", first);
		const gitDir = resolve(first, git(first, "rev-parse", "--git-dir"));
		rmSync(join(gitDir, "HEAD"));
		const output = run("setup-worktree.ts", second);
		assertGenerated(second, "wallpaperdb-featureid", 2);
		expect(output).toMatch(/Slug collision detected/);
		expect(output).toMatch(/Project name: wallpaperdb-featureid/);
		expect(output.includes(first)).toBeTruthy();
		expect(output.includes(second)).toBeTruthy();
		expect(output).toMatch(/administrative worktree name/);
		expect(output).not.toMatch(/Rename one branch/);
	},
);

function assertComposeDown(
	dockerLog: string,
	projectName: string,
	removeVolumes: boolean,
) {
	const commands = readFileSync(dockerLog, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.filter((args) => args.includes("down"));
	expect(commands.length).toBe(2);
	for (const [index, args] of commands.entries()) {
		expect(args[args.indexOf("-p") + 1]).toBe(projectName);
		expect(basename(args[args.indexOf("-f") + 1])).toBe(
			index === 0 ? "docker-compose.apps.yml" : "docker-compose.yml",
		);
		expect(args.includes("--volumes")).toBe(removeVolumes);
		expect(args.includes("--remove-orphans")).toBeTruthy();
		expect(args[args.indexOf("--profile") + 1]).toBe("*");
	}
}

test(
	"normal teardown uses the saved project name and releases the linked-worktree slot",
	commandTests,
	(t) => {
		const { addWorktree, git, prepare, run, dockerLog } = fixture(t);
		const cwd = addWorktree("normal-worktree", "original-branch");
		prepare(cwd);
		run("setup-worktree.ts", cwd);
		assertGenerated(cwd, "wallpaperdb-normal-worktree", 1);
		const gitDir = resolve(cwd, git(cwd, "rev-parse", "--git-dir"));
		git(cwd, "switch", "-c", "changed-branch");
		// The generated name is authoritative, including for an older setup.
		const path = join(cwd, ".worktree");
		writeFileSync(
			path,
			readFileSync(path, "utf8").replace(
				"wallpaperdb-normal-worktree",
				"wallpaperdb-saved-project",
			),
		);
		run("teardown-worktree.ts", cwd);
		assertComposeDown(dockerLog, "wallpaperdb-saved-project", true);
		expect(existsSync(join(gitDir, "worktree-slot"))).toBe(false);
	},
);

test("normal teardown preserves main-checkout volumes", commandTests, (t) => {
	const { main, prepare, run, dockerLog } = fixture(t);
	prepare(main);
	run("setup-worktree.ts", main);
	assertGenerated(main, "wallpaperdb", 0);
	run("teardown-worktree.ts", main);
	assertComposeDown(dockerLog, "wallpaperdb", false);
});

for (const [headState, name] of [
	["branch", "--MiXeD__Worktree!!--"],
	["detached", "L".repeat(80)],
	["missing", "___"],
]) {
	test(
		`stale teardown selects setup's project with ${headState} HEAD`,
		commandTests,
		(t) => {
			const { main, addWorktree, git, prepare, run, dockerLog } = fixture(t);
			const cwd = addWorktree(name, "original-branch");
			prepare(main);
			prepare(cwd);
			run("setup-worktree.ts", cwd);
			const projectName = readValues(
				join(cwd, ".worktree"),
			).COMPOSE_PROJECT_NAME;
			const gitDir = resolve(cwd, git(cwd, "rev-parse", "--git-dir"));
			if (headState === "branch") git(cwd, "branch", "-m", "renamed-branch");
			if (headState === "detached") git(cwd, "switch", "--detach", "HEAD");
			if (headState === "missing") rmSync(join(gitDir, "HEAD"));
			rmSync(cwd, { recursive: true });
			const slotFile = join(gitDir, "worktree-slot");
			const output = run("teardown-worktree.ts", main, "--slot-file", slotFile);
			assertComposeDown(dockerLog, projectName, true);
			expect(existsSync(slotFile)).toBe(false);
			expect(output.includes(`worktree: ${basename(gitDir)}`)).toBeTruthy();
			expect(output).not.toMatch(/branch:/);
		},
	);
}

test("setup gives Color Extractor its own database", commandTests, (t) => {
	const f = fixture(t);
	f.prepare(f.main);
	const service = join(f.main, "apps", "color-extractor");
	mkdirSync(service, { recursive: true });
	writeFileSync(
		join(service, ".env.example"),
		"DATABASE_URL=postgresql://wallpaperdb:wallpaperdb@localhost:5432/wallpaperdb_color_extractor\n",
	);
	f.run("setup-worktree.ts", f.main);
	expect(readValues(join(service, ".env"))).toStrictEqual({
		DATABASE_URL:
			"postgresql://wallpaperdb:wallpaperdb@postgres:5432/wallpaperdb_color_extractor",
	});
});

test(
	"setup generates Wallpaper connection addresses and the Bruno ingress URL",
	commandTests,
	(t) => {
		const f = fixture(t);
		f.prepare(f.main);
		const service = join(f.main, "apps", "wallpaper");
		const api = join(f.main, "api", "environments");
		mkdirSync(service, { recursive: true });
		mkdirSync(api, { recursive: true });
		writeFileSync(
			join(service, ".env.example"),
			[
				"DATABASE_URL=postgresql://wallpaperdb:wallpaperdb@localhost:5432/wallpaperdb_wallpaper",
				"NATS_URL=nats://localhost:4222",
				"OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318",
				"OTEL_SERVICE_NAME=wallpaper",
				"",
			].join("\n"),
		);
		writeFileSync(
			join(api, "local.bru.example"),
			"vars {\n  wallpaperBaseUrl: http://localhost:3010\n}\n",
		);
		f.run("setup-worktree.ts", f.main);
		expect(readValues(join(service, ".env"))).toStrictEqual({
			DATABASE_URL:
				"postgresql://wallpaperdb:wallpaperdb@postgres:5432/wallpaperdb_wallpaper",
			NATS_URL: "nats://nats:4222",
			OTEL_EXPORTER_OTLP_ENDPOINT: "http://lgtm:4318",
			OTEL_SERVICE_NAME: "wallpaper",
		});
		expect(readFileSync(join(api, "local.bru"), "utf8")).toMatch(
			/wallpaperBaseUrl: http:\/\/localhost:8000\/wallpaper/,
		);
	},
);
