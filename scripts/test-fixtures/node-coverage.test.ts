import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type TestContext } from "vitest";
import { serviceCompositionTests } from "../test-tags.ts";
import {
	productionCoverage,
	uncovered,
	uncoveredNodeShebang,
} from "./node-coverage.ts";

const productionEntry = new URL("../docker-validation.ts", import.meta.url)
	.pathname;

function collector(t: TestContext & object) {
	const root = mkdtempSync(join(tmpdir(), "wallpaperdb-node-coverage-test-"));
	t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const directory = join(root, "production-coverage");
	mkdirSync(directory);
	return {
		root,
		directory,
		env: {
			...process.env,
			NODE_V8_COVERAGE: directory,
			DOCKER_VALIDATION_LOCK_FILE: join(root, "host.lock"),
		},
	};
}

// Writes the empty report an interrupted exit-time coverage write leaves behind.
const interruptedReport = `const coverage = process.env.NODE_V8_COVERAGE;
if (coverage) require('node:fs').writeFileSync(require('node:path').join(coverage, 'coverage-interrupted.json'), '');
process.kill(process.pid, 'SIGKILL');`;

function recordedSources(directory: string) {
	return readdirSync(directory).flatMap((name) =>
		(
			JSON.parse(readFileSync(join(directory, name), "utf8")) as {
				result: { url: string }[];
			}
		).result.map((entry) => entry.url),
	);
}

test(
	"killed test-only Node commands leave no report in the production collector",
	serviceCompositionTests,
	(t) => {
		const c = collector(t);
		const [command, ...args] = uncovered([
			process.execPath,
			"-e",
			interruptedReport,
		]);
		const result = spawnSync(command, args, { env: c.env });
		expect(result.signal).toBe("SIGKILL");
		expect(readdirSync(c.directory)).toEqual([]);
	},
);

test(
	"killed test-only Node executables leave no report in the production collector",
	serviceCompositionTests,
	(t) => {
		const c = collector(t);
		const executable = join(c.root, "fixture");
		writeFileSync(
			executable,
			`${uncoveredNodeShebang}\n${interruptedReport}\n`,
			{
				mode: 0o700,
			},
		);
		const result = spawnSync(executable, { env: c.env });
		expect(result.signal).toBe("SIGKILL");
		expect(readdirSync(c.directory)).toEqual([]);
	},
);

test(
	"test-only Node programs given an empty collector write no report",
	serviceCompositionTests,
	(t) => {
		const c = collector(t);
		const result = spawnSync(process.execPath, ["-e", interruptedReport], {
			// Node copies its own collector into a child env that omits it.
			env: { ...c.env, NODE_V8_COVERAGE: "" },
		});
		expect(result.signal).toBe("SIGKILL");
		expect(readdirSync(c.directory)).toEqual([]);
	},
);

test(
	"a production child of an uncovered fixture still records coverage",
	serviceCompositionTests,
	(t) => {
		const c = collector(t);
		const restore = JSON.stringify(productionCoverage(c.env));
		const [command, ...args] = uncovered([
			process.execPath,
			"-e",
			`const { spawnSync } = require('node:child_process');
process.exit(spawnSync(process.execPath, [${JSON.stringify(productionEntry)}, '--status'], { stdio: 'inherit', env: { ...process.env, ...${restore} } }).status);`,
		]);
		const result = spawnSync(command, args, { env: c.env, encoding: "utf8" });
		expect(result.status, result.stderr).toBe(0);
		expect(recordedSources(c.directory)).toContain(
			pathToFileURL(productionEntry).href,
		);
	},
);
