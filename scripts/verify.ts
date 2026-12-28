import { spawn } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { errorCode, errorMessage } from "./lib/errors.ts";
import { maskPrivateData, reportPrivateValue } from "./lib/evidence-mask.ts";
import {
	evidenceSnapshot,
	evidenceText,
	evidenceUrl,
} from "./lib/evidence-privacy.ts";
import { type StackInputs, stackInputs } from "./lib/stack-inputs.ts";

// Starts, checks, drives, and removes a disposable stack owned by verification
// runs. The stack reuses this worktree's ports under its own Compose project,
// so it never touches the development stack's containers or volumes.

const root = process.env.VERIFY_ROOT || resolve(import.meta.dirname, "..");
const portKeys = [
	"INGRESS_PORT",
	"POSTGRES_HOST_PORT",
	"S3_API_HOST_PORT",
	"NATS_HOST_PORT",
	"REDIS_HOST_PORT",
	"OPENSEARCH_HOST_PORT",
	"OTEL_HTTP_HOST_PORT",
	"OTEL_GRPC_HOST_PORT",
] as const;
const infraServices = [
	"postgres",
	"redis",
	"seaweedfs",
	"opensearch",
	"nats",
	"lgtm",
	"asset-operator-inbox",
];

type Worktree = Record<string, string | undefined>;
type State = {
	project: string;
	head: string;
	dirty: boolean;
	// Missing when an older version of this script started the stack.
	inputs?: StackInputs;
	startedAt: string;
};

function readEnvFile(path: string): Worktree {
	if (!existsSync(path))
		throw new Error(`Missing ${path}. Run make install first.`);
	return parseEnv(readFileSync(path, "utf8"));
}

const worktree = readEnvFile(join(root, ".worktree"));
if (!worktree.COMPOSE_PROJECT_NAME || !worktree.INGRESS_PORT)
	throw new Error("Incomplete .worktree. Run make install first.");
const project = `${worktree.COMPOSE_PROJECT_NAME.slice(0, 55)}-verify`;
const verifyHome = resolve(
	process.env.VERIFY_HOME || join(tmpdir(), "wallpaperdb-verify"),
);
const home = join(verifyHome, project);
// Outside the tree that people copy evidence from.
const traces = join(`${verifyHome}-traces`, project);
// Older versions of this script could leave a signed-in session here.
const oldSession = join(home, "auth.json");
const stateFile = join(home, "state.json");
const evidenceRoot = join(home, "evidence");
const ingress = `http://localhost:${worktree.INGRESS_PORT}`;
const environment: NodeJS.ProcessEnv = {
	...process.env,
	...worktree,
	COMPOSE_PROJECT_NAME: project,
	COMPOSE_PROFILES: "",
	NODE_APP_BUILD_TARGET: "testing",
};
delete environment.PLAYWRIGHT_BASE_URL;

function run(
	command: string,
	args: readonly string[],
	{
		capture = false,
		timeout = 1_200_000,
		env = {},
	}: { capture?: boolean; timeout?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
	return new Promise((done, fail) => {
		const child = spawn(command, args, {
			cwd: root,
			env: { ...environment, ...env },
			stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
			timeout,
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk) => {
			stderr += chunk;
		});
		child.once("error", fail);
		child.once("close", (status) =>
			status === 0
				? done(stdout)
				: fail(
						new Error(
							`${command} ${args.join(" ")} exited ${status}.${stderr ? `\n${stderr.trim()}` : ""}`,
						),
					),
		);
	});
}

function compose(file: "infra" | "apps", ...args: string[]) {
	const path = `infra/docker-compose${file === "apps" ? ".apps" : ""}.yml`;
	return ["compose", "-p", project, "-f", path, ...args];
}

function isState(value: unknown): value is State {
	return (
		typeof value === "object" &&
		value !== null &&
		"project" in value &&
		value.project === project &&
		"head" in value &&
		typeof value.head === "string" &&
		"dirty" in value &&
		typeof value.dirty === "boolean" &&
		"startedAt" in value &&
		typeof value.startedAt === "string"
	);
}

function readState(): State | undefined {
	if (!existsSync(stateFile)) return undefined;
	const value: unknown = JSON.parse(readFileSync(stateFile, "utf8"));
	if (!isState(value))
		throw new Error(`Unrecognized verification state at ${stateFile}.`);
	return value;
}

async function checkout() {
	const git = (args: string[]) => run("git", args, { capture: true });
	return {
		head: (await git(["rev-parse", "HEAD"])).trim(),
		dirty: (await git(["status", "--porcelain"])).trim() !== "",
		inputs: await stackInputs(root, git),
	};
}

function staleness({ inputs }: State, current: StackInputs) {
	const changed =
		current.code !== inputs?.code
			? "Code"
			: current.config !== inputs.config && "Configuration";
	return changed
		? `${changed} of the running apps changed since start. Restart with make verify-stop verify-start.`
		: undefined;
}

async function projectResources() {
	const label = `label=com.docker.compose.project=${project}`;
	const found = await Promise.all(
		[
			["ps", "-aq", "--filter", label],
			["volume", "ls", "-q", "--filter", label],
			["network", "ls", "-q", "--filter", label],
		].map((args) => run("docker", args, { capture: true })),
	);
	return found.join("").trim() !== "";
}

async function portFree(key: string) {
	const port = Number(worktree[key]);
	await new Promise((done, fail) => {
		const server = createServer();
		server.once("error", (cause) =>
			fail(
				new Error(
					`${key}=${port} is in use (${errorCode(cause)}). This worktree's development stack (make stop) or an E2E run probably holds it. Stop it deliberately; never stop a stack you did not start.`,
				),
			),
		);
		server.listen({ port, host: "0.0.0.0", exclusive: true }, () =>
			server.close(done),
		);
	});
}

async function readiness() {
	const { verifyWebE2EEnvironment } = await import(
		"../apps/web-e2e/src/environment-contract.ts"
	);
	try {
		await verifyWebE2EEnvironment(environment, (url, options) =>
			fetch(url, { ...options, signal: AbortSignal.timeout(5000) }),
		);
	} catch (caught) {
		// The shared contract ends with E2E rerun advice that does not apply here.
		throw new Error(errorMessage(caught).split("\nExplicit local E2E")[0]);
	}
}

async function waitUntilReady(timeoutMs: number) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			return await readiness();
		} catch (caught) {
			if (Date.now() > deadline)
				throw new Error(`Stack not ready in time.\n${errorMessage(caught)}`);
			await delay(2000);
		}
	}
}

type Authority = {
	identityProviders?: { clerk?: { authorizedParties?: string[] } };
};

// Asset answers 401 to browsers on an origin it doesn't list, and the readiness
// probes can't see that because they don't sign in.
function assertIngressAuthorized() {
	const path = "apps/asset/.authority.json";
	const authority: Authority = JSON.parse(
		readFileSync(join(root, path), "utf8"),
	);
	if (authority.identityProviders?.clerk?.authorizedParties?.includes(ingress))
		return;
	throw new Error(
		[
			`${path} doesn't authorize this worktree's ingress, ${ingress}, so Asset would reject every signed-in request.`,
			"Add it, then run make verify-start again:",
			`make run PACKAGE=asset SCRIPT=dev:configure ARGS="--authorized-origin ${ingress}"`,
		].join("\n"),
	);
}

async function start() {
	if (readState())
		throw new Error(
			`A verification stack is already recorded at ${stateFile}. Run make verify-doctor, or make verify-stop first.`,
		);
	if (await projectResources())
		throw new Error(
			`Docker resources for ${project} exist without a state file. They were not started by this skill; inspect them before removing anything.`,
		);
	for (const key of portKeys) await portFree(key);
	// Regenerates the broker and Asset authority files that the stack mounts.
	await run("make", ["run", "PACKAGE=asset", "SCRIPT=dev:configure"]);
	assertIngressAuthorized();
	mkdirSync(home, { recursive: true });
	const state: State = {
		project,
		...(await checkout()),
		startedAt: new Date().toISOString(),
	};
	// Record ownership before creating any container so a failed start can be stopped.
	writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
	console.log(
		`Building images for ${project} at ${state.head.slice(0, 12)}${state.dirty ? " (dirty)" : ""}.`,
	);
	await run("docker", compose("apps", "build"));
	await run(
		"docker",
		compose(
			"infra",
			"up",
			"-d",
			"--wait",
			"--wait-timeout",
			"240",
			...infraServices,
		),
	);
	await run(
		"docker",
		compose("infra", "run", "--rm", "--no-deps", "nats-setup"),
	);
	await run("docker", compose("apps", "up", "-d", "--no-build"));
	await waitUntilReady(240_000);
	console.log(`READY ${ingress}/web/ (project ${project})`);
}

async function doctor() {
	const state = readState();
	if (!state)
		throw new Error(
			`No verification stack recorded at ${stateFile}. Run make verify-start.`,
		);
	const problems: string[] = [];
	const current = await checkout();
	console.log(`project   ${state.project}`);
	console.log(
		`built     ${state.head.slice(0, 12)}${state.dirty ? " +uncommitted" : ""} at ${state.startedAt}`,
	);
	console.log(
		`checkout  ${current.head.slice(0, 12)}${current.dirty ? " +uncommitted" : ""}`,
	);
	const stale = staleness(state, current.inputs);
	if (stale) problems.push(stale);
	const owner = await run(
		"docker",
		[
			"ps",
			"--filter",
			`label=com.docker.compose.project=${project}`,
			"--filter",
			`publish=${worktree.INGRESS_PORT}`,
			"--format",
			"{{.Names}}",
		],
		{ capture: true },
	);
	console.log(
		`ingress   ${ingress} served by ${owner.trim() || "nothing from this project"}`,
	);
	if (!owner.trim())
		problems.push(
			`Port ${worktree.INGRESS_PORT} is not published by ${project}.`,
		);
	try {
		await readiness();
		console.log("ready     web and all service /ready probes pass");
	} catch (caught) {
		problems.push(errorMessage(caught));
	}
	console.log(`evidence  ${evidenceRoot}`);
	if (problems.length) throw new Error(problems.join("\n"));
	console.log("HEALTHY");
}

type Journey = (tools: {
	page: unknown;
	context: unknown;
	expect: unknown;
	ingress: string;
	step: (label: string, action: () => Promise<unknown>) => Promise<void>;
	capture: (name: string) => Promise<void>;
}) => Promise<void>;

// Playwright resolves from apps/web-e2e at run time, so its types are not
// visible here. These describe only what sign-in and the log use.
type BrowserRequest = {
	method: () => string;
	url: () => string;
	failure: () => { errorText: string } | null;
};
type BrowserResponse = {
	status: () => number;
	url: () => string;
	request: () => BrowserRequest;
};
type SignInPage = {
	goto: (url: string) => Promise<unknown>;
	getByTestId: (id: string) => {
		fill: (value: string) => Promise<void>;
		click: () => Promise<void>;
	};
	waitForURL: (
		match: (url: URL) => boolean,
		options: { timeout: number },
	) => Promise<void>;
};
type SignInBrowser = {
	newContext: (options: object) => Promise<{
		newPage: () => Promise<SignInPage>;
		storageState: () => Promise<object>;
		close: () => Promise<void>;
	}>;
};

// Returns the session instead of saving it, so no failure can leave it on disk.
async function signIn(browser: SignInBrowser) {
	const env = {
		...readEnvFile(join(root, "apps/web-e2e/.env")),
		...process.env,
	};
	const auth = await import("../apps/web-e2e/src/auth-state.ts");
	const { email, password } = auth.resolveAuthCredentials(env);
	await auth.ensureAuthPersonaBypassesClientTrust(env);
	const context = await browser.newContext({ baseURL: `${ingress}/web` });
	const page = await context.newPage();
	await page.goto(`${ingress}/web/sign-in`);
	await page.getByTestId("sign-in-email-input").fill(email);
	await page.getByTestId("sign-in-password-input").fill(password);
	await page.getByTestId("sign-in-submit-button").click();
	await page.waitForURL((url: URL) => !url.pathname.endsWith("/sign-in"), {
		timeout: 20_000,
	});
	const session = await context.storageState();
	await context.close();
	return session;
}

function storedCredentials() {
	const path = join(root, "apps/web-e2e/.env");
	const env = {
		...(existsSync(path) ? readEnvFile(path) : {}),
		...process.env,
	};
	return ["E2E_BASE_TEST_EMAIL", "E2E_BASE_TEST_PASSWORD"]
		.map((key) => env[key]?.trim())
		.filter((value) => value !== undefined);
}

async function drive(args: string[]) {
	rmSync(oldSession, { force: true });
	const anonymous = args.includes("--anonymous");
	const trace = args.includes("--trace");
	const file = args.find((arg) => !arg.startsWith("--"));
	if (!file)
		throw new Error(
			"Usage: make verify-drive ARGS='<journey.ts> [--anonymous] [--trace]'",
		);
	const state = readState();
	if (!state)
		throw new Error("No verification stack recorded. Run make verify-start.");
	const stale = staleness(state, (await checkout()).inputs);
	if (stale) throw new Error(stale);
	await readiness();
	const privateValues = storedCredentials();
	const { chromium, expect } = createRequire(
		join(root, "apps/web-e2e/package.json"),
	)("@playwright/test");
	const browser = await chromium.launch();
	try {
		const storageState = anonymous ? undefined : await signIn(browser);
		await record({
			browser,
			expect,
			storageState,
			file,
			trace,
			state,
			privateValues,
		});
	} catch (caught) {
		// A failed sign-in names the account, or repeats what it typed.
		throw new Error(evidenceText(errorMessage(caught), privateValues));
	} finally {
		await browser.close();
	}
}

async function record({
	browser,
	expect,
	storageState,
	file,
	trace,
	state,
	privateValues,
}: {
	// Playwright's own types aren't visible here.
	// biome-ignore lint/suspicious/noExplicitAny: see above.
	browser: any;
	expect: unknown;
	storageState?: object;
	file: string;
	trace: boolean;
	state: State;
	privateValues: string[];
}) {
	const clean = (text: string) => evidenceText(text, privateValues);
	const title = basename(file, extname(file));
	// The name goes into paths, which are printed as they are.
	const name = clean(title) === title ? title : "journey";
	const drive = `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}`;
	const evidence = join(evidenceRoot, drive);
	const log = (text: string) => {
		const line = clean(text);
		appendFileSync(
			join(evidence, "steps.log"),
			`${new Date().toISOString()} ${line}\n`,
		);
		console.log(line);
	};
	// The mask misses a page opened with window.open, so its video stays out of
	// the evidence.
	const videos = mkdtempSync(join(tmpdir(), "wallpaperdb-verify-videos-"));
	process.once("exit", () => rmSync(videos, { recursive: true, force: true }));
	const context = await browser.newContext({
		baseURL: `${ingress}/web`,
		viewport: { width: 1280, height: 720 },
		recordVideo: { dir: videos, size: { width: 1280, height: 720 } },
		storageState,
	});
	await context.exposeBinding(
		reportPrivateValue,
		(_: unknown, value: string, replaced?: string) => {
			const index = replaced ? privateValues.lastIndexOf(replaced) : -1;
			if (index >= 0) privateValues.splice(index, 1);
			privateValues.push(value);
		},
	);
	await context.addInitScript({ content: maskPrivateData });
	if (trace)
		await context.tracing.start({ screenshots: true, snapshots: true });
	context.on("requestfailed", (request: BrowserRequest) =>
		log(
			`request failed ${request.method()} ${evidenceUrl(request.url())} ${request.failure()?.errorText}`,
		),
	);
	context.on("response", (response: BrowserResponse) => {
		if (response.status() >= 400)
			log(
				`response ${response.status()} ${response.request().method()} ${evidenceUrl(response.url())}`,
			);
	});
	const page = await context.newPage();
	mkdirSync(evidence, { recursive: true });
	page.on("console", (message: { type: () => string; text: () => string }) => {
		if (message.type() === "error") log(`console.error ${message.text()}`);
	});
	page.on("pageerror", (error: Error) => log(`pageerror ${error.message}`));
	const capture = async (shot: string) => {
		await page.screenshot({
			path: join(evidence, `${shot}.png`),
			fullPage: true,
		});
		writeFileSync(
			join(evidence, `${shot}.aria.yml`),
			evidenceSnapshot(
				await page.locator("body").ariaSnapshot(),
				privateValues,
			),
		);
		log(`captured ${shot}.png and ${shot}.aria.yml at ${page.url()}`);
	};
	const step = async (label: string, action: () => Promise<unknown>) => {
		log(`step ${label}`);
		await action();
		log(`pass ${label}`);
	};
	let failure: unknown;
	try {
		const journey: Journey = (await import(pathToFileURL(resolve(file)).href))
			.default;
		await journey({ page, context, expect, ingress, step, capture });
	} catch (caught) {
		failure = caught;
		log(`FAIL ${clean(errorMessage(caught)).split("\n")[0]}`);
	}
	// A journey can close its page, and the browser can crash. The result comes
	// first, and one failed file doesn't stop the others.
	const { inputs: _, ...stack } = state;
	const result = {
		journey: clean(basename(file)),
		anonymous: !storageState,
		status: failure ? "failed" : "passed",
		error: failure ? clean(errorMessage(failure)) : undefined,
		state: stack,
	};
	writeFileSync(
		join(evidence, "result.json"),
		`${JSON.stringify(result, null, 2)}\n`,
	);
	const save = (label: string, action: () => Promise<unknown>) =>
		action().catch((caught) => log(`${label} failed ${errorMessage(caught)}`));
	await save("capture", () => capture(failure ? "failure" : "final"));
	if (trace)
		await save("trace", async () => {
			const path = join(traces, `${drive}.zip`);
			await context.tracing.stop({ path });
			console.log(
				`Never attach or share this trace; it holds sessions and typed text: ${path}`,
			);
		});
	await save("close", () => context.close());
	await save("video", async () =>
		copyFileSync(await page.video().path(), join(evidence, "journey.webm")),
	);
	console.log(`${failure ? "FAILED" : "PASSED"} evidence: ${evidence}`);
	if (failure) process.exitCode = 1;
}

async function stop() {
	if (!readState())
		throw new Error(
			`No verification stack recorded at ${stateFile}. Nothing this skill started is running; inspect any other stack before removing it.`,
		);
	let failure: unknown;
	for (const file of ["apps", "infra"] as const) {
		try {
			await run(
				"docker",
				compose(
					file,
					"down",
					"--volumes",
					"--remove-orphans",
					...(file === "apps" ? ["--rmi", "local"] : []),
				),
				{ timeout: 180_000 },
			);
		} catch (caught) {
			failure ??= caught;
			console.error(errorMessage(caught));
		}
	}
	if (failure)
		throw new Error(
			`Cleanup of ${project} incomplete; state kept at ${stateFile} so make verify-stop can retry.`,
		);
	rmSync(stateFile, { force: true });
	rmSync(oldSession, { force: true });
	console.log(`STOPPED ${project}. Evidence kept in ${evidenceRoot}`);
}

const [command, ...rest] = process.argv.slice(2);
const commands: Record<string, () => Promise<void>> = {
	start,
	doctor,
	drive: () => drive(rest),
	stop,
};
const selected = command ? commands[command] : undefined;
if (!selected) {
	console.error(
		"Usage: node scripts/verify.ts start|doctor|drive <journey.ts> [--anonymous] [--trace]|stop",
	);
	process.exit(2);
}
try {
	await selected();
} catch (caught) {
	console.error(errorMessage(caught));
	process.exit(1);
}
