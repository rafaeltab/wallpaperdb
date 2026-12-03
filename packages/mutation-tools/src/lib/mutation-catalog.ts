import type { SuiteConfig } from "./mutation-types.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	git,
	isMutationSource,
	isMutationToolInput,
	mutationContext,
} from "./mutation-state.ts";

export const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
export function workspaceDirectories(root: string) {
	return [
		".",
		"scripts",
		"infra",
		...["apps", "packages", "experiments"].flatMap((parent) =>
			existsSync(join(root, parent))
				? readdirSync(join(root, parent)).map((name) => `${parent}/${name}`)
				: [],
		),
	].filter((directory) => existsSync(join(root, directory, "package.json")));
}
export function trackedFiles(root: string) {
	return [
		...new Set(
			execFileSync(
				"git",
				["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
				{ cwd: root, encoding: "utf8" },
			)
				.split("\0")
				.filter((file) => file && existsSync(join(root, file))),
		),
	].sort();
}
interface InventoryEntry {
	decision: string;
	reason?: string;
	followUp?: string;
	stages: string[];
}

function assertInventoryEntry(
	directory: string,
	entry: InventoryEntry | undefined,
	configured: boolean,
) {
	if (!entry)
		throw new Error(`Mutation support decision missing: ${directory}`);
	if (
		!["enabled", "excluded"].includes(entry.decision) ||
		(entry.decision === "enabled") !== configured
	)
		throw new Error(`Mutation inventory/configuration disagree: ${directory}`);
	if (entry.decision === "excluded" && (!entry.reason || !entry.followUp))
		throw new Error(
			`Mutation exclusion needs a reason and follow-up: ${directory}`,
		);
}

function changedFiles(root: string, base: string) {
	const ancestor = git(root, "merge-base", base, "HEAD");
	const commands = [
		["diff", "--name-only", "-z", ancestor],
		["ls-files", "--others", "--exclude-standard", "-z"],
	];
	return new Set(
		commands.flatMap((args) =>
			execFileSync("git", args, {
				cwd: root,
				encoding: "utf8",
			})
				.split("\0")
				.filter(Boolean),
		),
	);
}

function configuredSuites(
	root: string,
	directory: string,
	entry: InventoryEntry,
) {
	const path = join(root, directory, "mutation.config.json");
	if (!existsSync(path)) return [];
	const config: { suites: Record<string, SuiteConfig> } = json(path);
	const stages = Object.keys(config.suites ?? {}).sort();
	if (
		!stages.length ||
		stages.some((stage) => !["unit", "integration"].includes(stage)) ||
		JSON.stringify(stages) !== JSON.stringify([...entry.stages].sort())
	)
		throw new Error(
			`Mutation stage inventory/configuration disagree: ${directory}`,
		);
	return Object.entries(config.suites);
}

function eligibleSources(
	files: string[],
	directory: string,
	settings: SuiteConfig,
) {
	return files
		.filter((file) => file.startsWith(`${directory}/`))
		.map((file) => file.slice(directory.length + 1))
		.filter(
			(file) =>
				isMutationSource(file) &&
				(!settings.sourceRoots ||
					settings.sourceRoots.some((prefix) => file.startsWith(prefix))),
		);
}

function suiteInputChanged(
	file: string,
	workspace: string,
	watchRoots: string[],
	sourceFiles: string[],
) {
	if (isMutationToolInput(file) || file === "mutation.inventory.json")
		return true;
	return watchRoots.some((directory) => {
		if (file !== directory && !file.startsWith(`${directory}/`)) return false;
		return (
			directory !== workspace ||
			!sourceFiles.includes(file.slice(directory.length + 1))
		);
	});
}

function workspaceJobs(
	root: string,
	directory: string,
	entry: InventoryEntry,
	files: string[],
	changed: Set<string>,
	scope: string,
) {
	return configuredSuites(root, directory, entry).map(([suite, settings]) => {
		const sourceFiles = eligibleSources(files, directory, settings);
		const context = mutationContext(root, directory, suite, {
			...settings,
			sourceFiles,
		});
		const wide =
			scope === "all" ||
			[...changed].some((file) =>
				suiteInputChanged(file, directory, context.watchRoots, sourceFiles),
			);
		return {
			id: `${directory}:${suite}`,
			workspace: directory,
			suite,
			config: settings,
			sourceFiles,
			mutate: wide
				? sourceFiles
				: sourceFiles.filter((file) => changed.has(`${directory}/${file}`)),
			context,
			scope: wide ? "all" : "changed",
		};
	});
}

export function catalog(
	root: string,
	{
		package: selected,
		scope,
		base,
	}: { package?: string; scope: string; base: string },
) {
	const files = trackedFiles(root);
	const inventory: { workspaces: Record<string, InventoryEntry> } = json(
		join(root, "mutation.inventory.json"),
	);
	const directories = workspaceDirectories(root);
	for (const directory of directories) {
		assertInventoryEntry(
			directory,
			inventory.workspaces[directory],
			existsSync(join(root, directory, "mutation.config.json")),
		);
	}
	for (const directory of Object.keys(inventory.workspaces))
		if (!directories.includes(directory))
			throw new Error(`Stale mutation inventory entry: ${directory}`);
	const changed =
		scope === "changed" ? changedFiles(root, base) : new Set<string>();
	const jobs = directories
		.filter(
			(directory) => !selected || directory.split("/").at(-1) === selected,
		)
		.flatMap((directory) =>
			workspaceJobs(
				root,
				directory,
				inventory.workspaces[directory],
				files,
				changed,
				scope,
			),
		);
	if (selected && !jobs.length)
		throw new Error(
			`No enabled mutation suites for ${selected}; see mutation.inventory.json`,
		);
	return { jobs, inventory };
}
