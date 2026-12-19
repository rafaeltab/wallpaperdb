import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, matchesGlob } from "node:path";
import { expect, test } from "vitest";
import { serviceCompositionTests } from "./helpers/tags.ts";
import { repository } from "./lint.ts";

// Broader than any single rule's test classification on purpose: every
// file a test-hygiene rule checks, including test-fixture package sources.
const testFilePattern =
	/(?:^|\/)(?:test|tests|specs|__tests__)\/.*\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$|^packages\/[^/]*test-fixtures\/src\/.*\.[cm]?[jt]sx?$/;

test(
	"excludes no tracked test file through a biome.json negation except the documented vendored and fixture files",
	serviceCompositionTests,
	() => {
		const tracked = execFileSync("git", ["ls-files"], {
			cwd: repository,
			encoding: "utf8",
		})
			.split("\n")
			.filter(Boolean);
		const testFiles = tracked.filter((file) => testFilePattern.test(file));
		const excludedTests = new Set<string>();
		for (const config of tracked.filter(
			(file) => file === "biome.json" || file.endsWith("/biome.json"),
		)) {
			const directory = dirname(config);
			const prefix = directory === "." ? "" : `${directory}/`;
			const parsed: { files?: { includes?: string[] } } = JSON.parse(
				readFileSync(join(repository, config), "utf8"),
			);
			const negations = (parsed.files?.includes ?? [])
				.filter((pattern) => pattern.startsWith("!"))
				.map((pattern) => pattern.replace(/^!+/, ""));
			for (const file of testFiles) {
				if (!file.startsWith(prefix)) continue;
				const relative = file.slice(prefix.length);
				if (
					negations.some(
						(pattern) =>
							matchesGlob(relative, pattern) ||
							matchesGlob(relative, `${pattern}/**`),
					)
				)
					excludedTests.add(file);
			}
		}

		expect([...excludedTests].sort()).toStrictEqual([
			"packages/coverage-tools/test/fixtures/crap/callbacks.test.ts",
			"packages/coverage-tools/test/fixtures/crap/callbacks.ts",
			"packages/istanbul-lib-coverage/test/coverage-map.test.ts",
			"packages/istanbul-lib-coverage/test/file.test.ts",
			"packages/istanbul-lib-coverage/test/foreign-instance.test.ts",
			"packages/istanbul-lib-coverage/test/index.test.ts",
			"packages/istanbul-lib-coverage/test/percent.test.ts",
		]);
	},
);
