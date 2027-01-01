import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { functionalDetailTests } from "./test-tags.ts";

function workflowJobs(workflow: "ci" | "e2e") {
	const source = readFileSync(
		new URL(`../.github/workflows/${workflow}.yml`, import.meta.url),
		"utf8",
	);
	const jobs = new Map<string, string>();
	for (const section of source.split(/^ {2}(?=[\w-]+:\n)/m)) {
		const match = section.match(/^([\w-]+):\n/);
		if (match) {
			jobs.set(match[1], section);
		}
	}
	return jobs;
}

test(
	"browser install scripts preserve local --with-deps installs and expose headless-shell CI installs without --with-deps",
	functionalDetailTests,
	() => {
		const readScripts = (manifestPath: string) =>
			(
				JSON.parse(readFileSync(manifestPath, "utf8")) as {
					scripts: Record<string, string>;
				}
			).scripts;

		const webE2e = readScripts("apps/web-e2e/package.json");
		const web = readScripts("apps/web/package.json");
		const reactMuuri = readScripts("packages/react-muuri/package.json");

		// Local developer install scripts retain system dependencies and full Chromium.
		expect(webE2e["test:browser:install"]).toBe(
			"playwright install --with-deps chromium",
		);
		expect(web["test:browser:install"]).toBe(
			"playwright install --with-deps chromium",
		);
		expect(reactMuuri["test:browser:install"]).toBe(
			"playwright install --with-deps chromium",
		);

		// CI install scripts drop --with-deps on ubuntu-24.04 and use --only-shell for Chromium.
		expect(webE2e["test:browser:install:ci"]).toBe(
			"playwright install --only-shell chromium",
		);
	},
);

test(
	"CI workflow always installs the Chromium headless shell without --with-deps",
	functionalDetailTests,
	() => {
		const ciJob = workflowJobs("ci").get("ci");
		expect(ciJob).toBeDefined();
		expect(ciJob).toContain("runs-on: ubuntu-24.04");
		expect(ciJob).toContain(
			"run: make run PACKAGE=web-e2e SCRIPT=test:browser:install:ci\n",
		);
		expect(ciJob).not.toContain("--dry=json");
		expect(ciJob).not.toMatch(/SCRIPT=test:browser:install(?:\s|$)/);
		const install = ciJob?.indexOf("SCRIPT=test:browser:install:ci") ?? -1;
		expect(ciJob?.indexOf("run: make check")).toBeLessThan(install);
		expect(install).toBeLessThan(ciJob?.indexOf("run: make coverage") ?? -1);
	},
);

test(
	"browser E2E installs only the Chromium headless shell without --with-deps and container E2E installs no browser",
	functionalDetailTests,
	() => {
		const jobs = workflowJobs("e2e");
		const browserE2e = jobs.get("e2e");
		const containerE2e = jobs.get("container_e2e");

		expect(browserE2e).toBeDefined();
		expect(browserE2e).toContain("runs-on: ubuntu-24.04");
		expect(browserE2e).toContain(
			"make run PACKAGE=web-e2e SCRIPT=test:browser:install:ci",
		);
		expect(browserE2e).not.toMatch(/SCRIPT=test:browser:install(?:\s|$)/);

		expect(containerE2e).toBeDefined();
		expect(containerE2e).toContain("runs-on: ubuntu-24.04");
		expect(containerE2e).not.toContain("test:browser:install");
	},
);
