import type {
	MutationReport,
	Mutant,
	SuiteConfig,
	Baseline,
	Discovery,
	Position,
	TestResult,
} from "./mutation-types.ts";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { release } from "node:os";
import { createRequire } from "node:module";
import { isProcessed, mergeReports } from "./mutation-results.ts";

const version = 1;
const digest = (value: string | NodeJS.ArrayBufferView) =>
	createHash("sha256").update(value).digest("hex");
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const isPosition = (value: { line: number; column: number }) =>
	Number.isSafeInteger(value?.line) &&
	value.line > 0 &&
	Number.isSafeInteger(value.column) &&
	value.column > 0;
const runtime = {
	node: process.version,
	versions: process.versions,
	platform: process.platform,
	arch: process.arch,
	// Hosted Ubuntu images can use different host kernels on consecutive runs.
	// The distribution and libc identify the userland executing Node and tests.
	os:
		process.platform === "linux" && existsSync("/etc/os-release")
			? Object.fromEntries(
					readFileSync("/etc/os-release", "utf8")
						.split("\n")
						.map((line) => /^(ID|VERSION_ID)=["']?([^"']*)["']?$/.exec(line))
						.filter((value) => value !== null && value !== undefined)
						.map((match) => [match[1], match[2]]),
				)
			: { release: release() },
	libc:
		(process.report.getReport() as { header: { glibcVersionRuntime?: string } })
			.header.glibcVersionRuntime ?? "not-glibc",
};
export const isMutationSource = (file: string) =>
	file.startsWith("src/") &&
	/\.[cm]?[jt]sx?$/.test(file) &&
	!/\.(?:d|test|spec|stories)\.[cm]?[jt]sx?$/.test(file) &&
	file !== "src/routeTree.gen.ts";
const isTest = (file: string) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);
export const isMutationToolInput = (file: string) =>
	/^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|turbo\.json|mise\.(?:toml|lock))$/.test(
		file,
	) ||
	file.startsWith("patches/") ||
	file.startsWith("packages/mutation-tools/src/") ||
	file.startsWith("packages/mutation-tools/bin/") ||
	file === "packages/mutation-tools/package.json" ||
	file === "scripts/lib/docker-queue.ts" ||
	/^scripts\/(?:lib\/)?mutation/.test(file);

export function git(root: string, ...args: string[]) {
	return execFileSync("git", args, {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}
function manifests(root: string) {
	const directories = [".", "scripts", "infra"];
	for (const parent of ["apps", "packages", "experiments"]) {
		if (existsSync(join(root, parent)))
			for (const d of readdirSync(join(root, parent), {
				withFileTypes: true,
			})) {
				if (d.isDirectory()) directories.push(`${parent}/${d.name}`);
			}
	}
	return new Map(
		directories
			.filter((d) => existsSync(join(root, d, "package.json")))
			.map((directory) => {
				const manifest = readJson(join(root, directory, "package.json"));
				return [manifest.name, { directory, manifest }];
			}),
	);
}
function workspaceDependencies(
	all: ReturnType<typeof manifests>,
	workspace: string,
	manifest: Parameters<typeof manifestDependencyNames>[0],
) {
	const dependencies = new Set<string>();
	function visit(manifest: Parameters<typeof manifestDependencyNames>[0]) {
		for (const name of manifestDependencyNames(manifest)) {
			const dependency = all.get(name);
			if (
				!dependency ||
				dependency.directory === workspace ||
				dependencies.has(dependency.directory)
			)
				continue;
			dependencies.add(dependency.directory);
			visit(dependency.manifest);
		}
	}
	visit(manifest);
	return dependencies;
}

function manifestDependencyNames(manifest: {
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
}) {
	return Object.keys({
		...manifest.dependencies,
		...manifest.devDependencies,
		...manifest.peerDependencies,
		...manifest.optionalDependencies,
	});
}

function isRelativeInput(file: string) {
	return (
		typeof file === "string" &&
		!isAbsolute(file) &&
		!file.includes("\\") &&
		!file.split("/").some((part) => ["", ".", ".."].includes(part))
	);
}

function externalMutationInputs(root: string, externalInputs: string[]) {
	for (const file of externalInputs)
		if (!isRelativeInput(file) || !existsSync(join(root, file)))
			throw new Error(`Invalid external mutation input: ${file}`);
	return externalInputs;
}

function isCompatibilityFile(
	file: string,
	dependencies: Set<string>,
	externalInputs: string[],
) {
	return (
		isMutationToolInput(file) ||
		[...dependencies].some((directory) => file.startsWith(`${directory}/`)) ||
		externalInputs.includes(file)
	);
}

function isTrackedByStryker(file: string, sourceFiles: string[] | undefined) {
	return (
		(sourceFiles ? sourceFiles.includes(file) : isMutationSource(file)) ||
		isTest(file)
	);
}

function fingerprintFiles(
	root: string,
	workspace: string,
	dependencies: Set<string>,
	externalInputs: string[],
	sourceFiles: string[] | undefined,
) {
	const files = execFileSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		{ cwd: root, encoding: "utf8" },
	)
		.split("\0")
		.filter((value) => value !== null && value !== undefined);
	const compatibility: string[][] = [];
	const inputs: string[][] = [];
	for (const file of [...new Set([...files, ...externalInputs])].sort()) {
		if (!existsSync(join(root, file))) continue;
		const inside = file.startsWith(`${workspace}/`);
		if (!inside && !isCompatibilityFile(file, dependencies, externalInputs))
			continue;
		const entry = [file, digest(readFileSync(join(root, file)))];
		if (
			inside &&
			isTrackedByStryker(file.slice(workspace.length + 1), sourceFiles)
		)
			inputs.push(entry);
		else compatibility.push(entry);
	}
	return { compatibility, inputs };
}

/** Inputs Stryker cannot track are separate from source/test inputs it diffs. */
export function mutationContext(
	root: string,
	workspace: string,
	suite: string,
	config: SuiteConfig,
) {
	if (!/^[a-z][a-z0-9-]*$/.test(suite))
		throw new Error("Invalid mutation suite");
	const all = manifests(root);
	const own = [...all.values()].find((entry) => entry.directory === workspace);
	if (!own) throw new Error(`Unknown workspace: ${workspace}`);
	const dependencies = workspaceDependencies(all, workspace, own.manifest);
	const externalInputs = externalMutationInputs(
		root,
		config.externalInputs ?? [],
	);
	const { compatibility, inputs } = fingerprintFiles(
		root,
		workspace,
		dependencies,
		externalInputs,
		config.sourceFiles,
	);
	const environment = (config.environmentKeys ?? []).map((name: string) => [
		name,
		digest(
			JSON.stringify(
				name === "MUTATION_REDIS_ISOLATED"
					? process.env[name] === "1"
					: (process.env[name] ?? null),
			),
		),
	]);
	const require = createRequire(import.meta.url);
	const tools = [
		"@stryker-mutator/core",
		"@stryker-mutator/vitest-runner",
		"vitest",
	].map((name) => [name, require(`${name}/package.json`).version]);
	const key = digest(
		JSON.stringify({
			version,
			workspace,
			suite,
			config: { ...config, sourceFiles: undefined },
			compatibility,
			environment,
			runtime,
			tools,
		}),
	);
	const common = git(
		root,
		"rev-parse",
		"--path-format=absolute",
		"--git-common-dir",
	);
	return {
		root,
		workspace,
		suite,
		config,
		compatibility: {
			runtime,
			diagnostics: { kernelRelease: release() },
			tools,
			configDigest: digest(JSON.stringify(config)),
			externalInputsDigest: digest(JSON.stringify(compatibility)),
			environmentDigest: digest(JSON.stringify(environment)),
		},
		key,
		inputDigest: digest(JSON.stringify([key, inputs])),
		watchRoots: [workspace, ...dependencies, ...externalInputs],
		cacheDirectory: join(
			common,
			"mutation",
			`v${version}`,
			basename(workspace),
			suite,
			key,
		),
	};
}
function validateReportPaths(report: MutationReport) {
	for (const [name, file] of Object.entries({
		...report.files,
		...report.testFiles,
	})) {
		if (
			isAbsolute(name) ||
			name.includes("\\") ||
			name.split("/").includes("..")
		)
			throw new Error(`Unsafe report path: ${name}`);
		if (typeof file.source !== "string")
			throw new Error(`Missing source: ${name}`);
	}
}

function positionPrecedesOrEquals(start: Position, end: Position) {
	return (
		end.line > start.line ||
		(end.line === start.line && end.column >= start.column)
	);
}

function validRange(start: Position, end: Position) {
	return (
		isPosition(start) && isPosition(end) && positionPrecedesOrEquals(start, end)
	);
}

function validateMutantIdentity(mutant: Mutant) {
	if (
		typeof mutant?.id !== "string" ||
		typeof mutant.mutatorName !== "string" ||
		(mutant.replacement !== undefined &&
			typeof mutant.replacement !== "string") ||
		!validRange(mutant.location?.start, mutant.location?.end)
	)
		throw new Error("Invalid mutant identity");
}

function validateTestReferences(references: string[] | undefined) {
	if (
		references !== undefined &&
		(!Array.isArray(references) ||
			references.some((id) => typeof id !== "string"))
	)
		throw new Error("Invalid mutant test references");
}

function validateMutant(mutant: Mutant) {
	validateMutantIdentity(mutant);
	validateTestReferences(mutant.coveredBy);
	validateTestReferences(mutant.killedBy);
	if (mutant.status === "Survived" && mutant.testsCompleted === 0)
		throw new Error("Surviving mutation ran zero tests");
}

function validTestLocation(location: TestResult["location"]) {
	if (location === undefined) return true;
	if (!isPosition(location?.start)) return false;
	return location.end === undefined || validRange(location.start, location.end);
}

function validateTest(test: TestResult) {
	if (
		typeof test?.id !== "string" ||
		typeof test.name !== "string" ||
		!validTestLocation(test.location)
	)
		throw new Error("Invalid test identity");
}

export function validateReport(report: MutationReport) {
	if (report?.schemaVersion !== "1.0" || !report.files || !report.testFiles)
		throw new Error("Invalid Stryker report");
	validateReportPaths(report);
	for (const file of Object.values(report.files)) {
		if (!Array.isArray(file.mutants)) throw new Error("Missing mutant results");
		for (const mutant of file.mutants) validateMutant(mutant);
	}
	for (const file of Object.values(report.testFiles)) {
		if (!Array.isArray(file.tests)) throw new Error("Missing test results");
		for (const test of file.tests) validateTest(test);
	}
}

const isDigest = (value: string) =>
	typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function isCanonicalTimestamp(value: string) {
	// Snapshots are sorted lexically, so require the publisher's canonical UTC form.
	return (
		typeof value === "string" &&
		Number.isFinite(Date.parse(value)) &&
		new Date(value).toISOString() === value
	);
}

function isDiscoveryFile(file: string) {
	return (
		typeof file === "string" &&
		isMutationSource(file) &&
		!file.includes("\\") &&
		!file.includes("\0") &&
		!file.split("/").some((part) => ["", ".", ".."].includes(part))
	);
}

function validateDiscovery(discovery: Discovery | undefined) {
	if (discovery === undefined) return;
	if (
		!discovery ||
		!Array.isArray(discovery.files) ||
		!Array.isArray(discovery.selected)
	)
		throw new Error("Invalid checkpoint discovery");
	if (
		![...discovery.files, ...discovery.selected].every(isDiscoveryFile) ||
		discovery.selected.some((file) => !discovery.files.includes(file))
	)
		throw new Error("Invalid checkpoint discovery");
}

export function validateBaseline(state: Baseline) {
	if (
		state?.version !== version ||
		!isDigest(state.key) ||
		!isDigest(state.inputDigest)
	)
		throw new Error("Invalid checkpoint identity");
	if (!isCanonicalTimestamp(state.createdAt))
		throw new Error("Invalid checkpoint creation timestamp");
	validateDiscovery(state.discovery);
	validateReport(state.report);
}
export function mutantCount(report: MutationReport) {
	return Object.values(report.files).reduce((n, f) => n + f.mutants.length, 0);
}
/** Immutable snapshots avoid overwriting another worktree's in-progress report. */
export function publishBaseline(
	context: ReturnType<typeof mutationContext>,
	report: MutationReport,
	{
		complete = false,
		discovery,
		provenance,
	}: {
		complete?: boolean;
		discovery?: Discovery;
		provenance?: Record<string, string | undefined>;
	} = {},
) {
	const portable = structuredClone(report);
	delete portable.config;
	delete portable.projectRoot;
	const envelope = {
		version,
		key: context.key,
		inputDigest: context.inputDigest,
		complete,
		discovery,
		provenance:
			provenance ??
			Object.fromEntries(
				Object.keys(report.files).map((file) => [file, context.inputDigest]),
			),
		compatibility: context.compatibility,
		createdAt: new Date().toISOString(),
		report: portable,
	};
	validateBaseline(envelope);
	mkdirSync(context.cacheDirectory, { recursive: true });
	const file = join(
		context.cacheDirectory,
		`${Date.now()}-${randomUUID()}.json`,
	);
	const temp = `${file}.tmp`;
	writeFileSync(temp, JSON.stringify(envelope));
	renameSync(temp, file);
	return file;
}
export function importBaseline(
	context: Pick<ReturnType<typeof mutationContext>, "cacheDirectory" | "key">,
	file: string,
) {
	const state = readJson(file);
	if (
		state.version !== version ||
		state.key !== context.key ||
		!/^[a-f0-9]{64}$/.test(state.inputDigest)
	)
		return false;
	validateBaseline(state);
	mkdirSync(context.cacheDirectory, { recursive: true });
	const destination = join(
		context.cacheDirectory,
		`${Date.now()}-${randomUUID()}.json`,
	);
	writeFileSync(`${destination}.tmp`, JSON.stringify(state));
	renameSync(`${destination}.tmp`, destination);
	return true;
}
type MutationContext = ReturnType<typeof mutationContext>;

function loadSnapshots(context: MutationContext) {
	if (!existsSync(context.cacheDirectory)) return [];
	const entries: Baseline[] = [];
	for (const file of readdirSync(context.cacheDirectory).filter((file) =>
		file.endsWith(".json"),
	)) {
		try {
			const state = readJson(join(context.cacheDirectory, file));
			validateBaseline(state);
			if (state.version === version && state.key === context.key)
				entries.push(state);
		} catch {
			/* A corrupt checkpoint cannot establish a result. Try another snapshot. */
		}
	}
	return entries;
}

function bestSnapshot(entries: Baseline[], currentDigest: string) {
	entries.sort(
		(a, b) =>
			Number(b.inputDigest === currentDigest) -
				Number(a.inputDigest === currentDigest) ||
			mutantCount(b.report) - mutantCount(a.report) ||
			b.createdAt.localeCompare(a.createdAt),
	);
	return entries[0];
}

type FileEvidence = { inputDigest: string; terminal: boolean };

function provenanceOf(entry: Baseline, file: string) {
	return entry.provenance?.[file] ?? entry.inputDigest;
}

function hasTerminalEvidence(mutants: Mutant[]) {
	return mutants.some(
		(mutant) => isProcessed(mutant) || mutant.conflictingStatuses?.length,
	);
}

function preferEvidence(
	next: FileEvidence,
	previous: FileEvidence | undefined,
	snapshotDigest: string,
) {
	if (!previous || previous.inputDigest === next.inputDigest) return true;
	if (next.inputDigest === snapshotDigest) return true;
	return (
		previous.inputDigest !== snapshotDigest &&
		(next.terminal || !previous.terminal)
	);
}

function selectProvenance(entries: Baseline[], snapshotDigest: string) {
	const selected = new Map<string, FileEvidence>();
	for (const entry of entries)
		for (const [file, report] of Object.entries(entry.report.files)) {
			const inputDigest = provenanceOf(entry, file);
			const previous = selected.get(file);
			const terminal =
				hasTerminalEvidence(report.mutants) ||
				(previous?.inputDigest === inputDigest && previous.terminal);
			const next = { inputDigest, terminal };
			// A later plan cannot relabel terminal evidence from another input digest.
			if (preferEvidence(next, previous, snapshotDigest))
				selected.set(file, next);
		}
	return Object.fromEntries(
		[...selected].map(([file, evidence]) => [file, evidence.inputDigest]),
	);
}

function mergeSnapshots(
	entries: Baseline[],
	provenance: Record<string, string>,
) {
	return mergeReports(
		entries.map((entry) => ({
			...entry.report,
			files: Object.fromEntries(
				Object.entries(entry.report.files).filter(
					([file]) => provenanceOf(entry, file) === provenance[file],
				),
			),
		})),
	);
}

function canReuseMutant(mutant: Mutant, hasCurrentProvenance: boolean) {
	return (
		hasCurrentProvenance &&
		!["RuntimeError", "CompileError", "Ignored", "Pending"].includes(
			mutant.status,
		)
	);
}

function filterResults(
	report: MutationReport,
	provenance: Record<string, string>,
	currentDigest: string,
	snapshotDigest: string,
	forExecution: boolean,
) {
	const staleSnapshot = snapshotDigest !== currentDigest;
	for (const [name, file] of Object.entries(report.files))
		file.mutants = file.mutants.filter(
			(mutant) =>
				!(mutant.static && staleSnapshot) &&
				(!forExecution ||
					canReuseMutant(mutant, provenance[name] === currentDigest)),
		);
}

function mergeDiscovery(entries: Baseline[]) {
	const discoveries = entries
		.map((entry) => entry.discovery)
		.filter((value) => value !== null && value !== undefined);
	if (!discoveries.length) return undefined;
	return {
		files: [...new Set(discoveries.flatMap((discovery) => discovery.files))],
		selected: [
			...new Set(discoveries.flatMap((discovery) => discovery.selected)),
		],
	};
}

export function restoreBaseline(
	context: MutationContext,
	{ forExecution = false }: { forExecution?: boolean } = {},
) {
	const entries = loadSnapshots(context);
	const state = bestSnapshot(entries, context.inputDigest);
	if (!state) return null;
	// Preserve independent writers' completed results within the same input digest.
	const compatible = entries
		.filter((entry) => entry.inputDigest === state.inputDigest)
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	const provenance = selectProvenance(compatible, state.inputDigest);
	const report = mergeSnapshots(compatible, provenance);
	filterResults(
		report,
		provenance,
		context.inputDigest,
		state.inputDigest,
		forExecution,
	);
	report.projectRoot = resolve(context.root, context.workspace);
	return {
		...state,
		report,
		provenance,
		discovery: mergeDiscovery(compatible),
	};
}
