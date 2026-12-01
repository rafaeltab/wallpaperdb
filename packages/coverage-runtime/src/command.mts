#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readlinkSync } from "node:fs";
import {
	mkdir,
	open,
	readFile,
	readdir,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { coverageWorkspaces } from "./inventory.mjs";
import { coverageMap, publishReports } from "./publish-reports.mjs";
import { reportInput } from "./report-input.mjs";

const root = resolve(
	process.env.WALLPAPERDB_COVERAGE_REPO_ROOT ?? process.cwd(),
);
const output = resolve(root, "coverage");
const shards = ["repository", "factory"];

export async function clearAggregate(directory = output) {
	await mkdir(directory, { recursive: true });
	for (const name of await readdir(directory))
		if (![".crap-lock", ".producer.lock", "shards"].includes(name))
			await rm(resolve(directory, name), { recursive: true, force: true });
}

async function openProducerLock(path: string) {
	try {
		const pid = Number(await readFile(path, "utf8"));
		if (Number.isSafeInteger(pid) && pid > 0) {
			try {
				process.kill(pid, 0);
			} catch (error) {
				if (
					!(error instanceof Error && "code" in error && error.code === "ESRCH")
				)
					throw error;
				await unlink(path);
			}
		}
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
			throw error;
	}
	const handle = await open(path, "wx");
	try {
		await handle.writeFile(String(process.pid));
	} finally {
		await handle.close();
	}
}

function runTasks(
	filters: string[],
	force: boolean,
	all: boolean,
	docker: boolean,
) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		MAKEFLAGS: (process.env.MAKEFLAGS || "").split(" -- ")[0],
	};
	for (const key of ["MAKEOVERRIDES", "PACKAGE", "ARGS", "SCRIPT"])
		delete env[key];
	const args = [
		"coverage-tasks",
		...(all
			? ["COVERAGE_TASK=coverage", "COVERAGE_FILTERS=--filter=//"]
			: [
					`COVERAGE_FILTERS=${filters.map((name) => `--filter=${name}`).join(" ")}`,
				]),
		`FORCE=${force ? 1 : 0}`,
		`COVERAGE_DOCKER=${docker ? 1 : 0}`,
	];
	const stdio: Array<"inherit" | "ignore" | number> = [
		"inherit",
		"inherit",
		"inherit",
	];
	const fd = Number(env.WALLPAPERDB_DOCKER_LEASE_FD);
	if (
		Number.isSafeInteger(fd) &&
		fd >= 3 &&
		readlinkSync(`/proc/self/fd/${fd}`) === env.WALLPAPERDB_DOCKER_LEASE_FILE
	) {
		while (stdio.length <= fd) stdio.push("ignore");
		stdio[fd] = fd;
	}
	const result = spawnSync("make", args, { cwd: root, env, stdio });
	if (result.error) throw result.error;
	assert.equal(result.status, 0, "Coverage test tasks failed");
}

async function main() {
	const args = process.argv.slice(2);
	let selected: string[] | undefined;
	let force = false;
	let mode = "run";
	for (const [index, arg] of args.entries()) {
		if (index && ["--package", "--packages"].includes(args[index - 1]))
			continue;
		switch (arg) {
			case "--force":
				force = true;
				break;
			case "--merge-only":
				mode = "merge";
				break;
			case "--merge-shards":
				mode = "shards";
				break;
			case "--package":
			case "--packages":
				selected = args[index + 1]?.split(",");
				assert.ok(
					selected?.every((name) => /^[a-z0-9-]+$/.test(name)),
					"Select workspace short names",
				);
				break;
			default:
				throw new Error(`Unknown coverage argument: ${arg}`);
		}
	}
	const shard = mode === "shards" ? undefined : process.env.CI_WORKSPACE_FILTER;
	assert.ok(
		!shard || ["@wallpaperdb/factory", "!@wallpaperdb/factory"].includes(shard),
		"Unsupported CI shard",
	);
	const all = !shard && !selected;
	const shortName = (name: string) =>
		name === "//" ? "root" : name.split("/").at(-1);
	selected = selected?.map((name) => (name === "infra" ? "infra-local" : name));
	const workspaces = (await coverageWorkspaces(root)).filter(({ name }) => {
		if (selected && !selected.some((value) => value === shortName(name)))
			return false;
		if (!shard) return true;
		return (
			(name === "@wallpaperdb/factory") === (shard === "@wallpaperdb/factory")
		);
	});
	assert.ok(
		workspaces.length,
		"No unit/integration coverage producers selected",
	);
	for (const name of selected ?? [])
		assert.ok(
			workspaces.some((workspace) => shortName(workspace.name) === name),
			`No unit/integration coverage producer for ${name}`,
		);
	const reports =
		mode === "shards"
			? shards.map((name) => ({
					path: `coverage/shards/${name}/coverage-final.json`,
					workspace: ".",
				}))
			: workspaces.flatMap(({ directory, reports }) =>
					reports.map((path) => ({
						path: `${path}/coverage-final.json`,
						workspace: directory,
					})),
				);

	// The root Turbo merge runs as the final task under the caller's lock.
	const lock = resolve(output, ".producer.lock");
	await mkdir(output, { recursive: true });
	if (mode === "run") await openProducerLock(lock);
	try {
		await clearAggregate();
		if (mode === "run") {
			for (const { path } of reports)
				await rm(resolve(root, path), { force: true });
			const docker = workspaces.some(
				({ name, tasks }) =>
					tasks.includes("integration") ||
					name === "@wallpaperdb/url-ipv4-resolver",
			);
			runTasks(
				workspaces.map(({ name }) => name),
				force,
				all,
				docker,
			);
			if (all) return;
		}
		const merged = coverageMap({});
		for (const { path, workspace } of reports) {
			const data = JSON.parse(await readFile(resolve(root, path), "utf8"));
			merged.merge(coverageMap(reportInput(data, root, workspace)));
		}
		const portable = Object.fromEntries(
			merged.files().map((absolute) => {
				const path = relative(root, absolute).split(sep).join("/");
				return [path, { ...merged.fileCoverageFor(absolute).toJSON(), path }];
			}),
		);
		await publishReports(merged.toJSON(), output, portable);
		await writeFile(
			resolve(output, "compiled-manifest.json"),
			JSON.stringify({
				workspaces: workspaces.map(({ directory }) => directory),
				reports: reports.map(({ path }) => path),
			}),
		);
	} catch (error) {
		await clearAggregate();
		throw error;
	} finally {
		if (mode === "run") await unlink(lock);
	}
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
