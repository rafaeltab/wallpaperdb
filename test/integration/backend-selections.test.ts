import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { createVitest, parseCLI } from "vitest/node";
import { serviceCompositionTests } from "../helpers/tags.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));

function emitted(file: string) {
	return path.join(
		"dist/compiled",
		file.replace(/\.mts$/, ".mjs").replace(/\.ts$/, ".js"),
	);
}

const services = [
	"asset",
	"color-extractor",
	"gateway",
	"ingestor",
	"tags",
	"user",
	"variant-generator",
	"wallpaper",
];

async function testFiles(root: string) {
	return (
		await Promise.all(
			["src", "test"].map(async (directory) =>
				(
					await readdir(path.join(root, directory), { recursive: true })
				)
					.filter((file) => file.endsWith(".test.ts"))
					.map((file) => emitted(path.join(directory, file))),
			),
		)
	)
		.flat()
		.sort();
}

describe("backend test selections", serviceCompositionTests, () => {
	test.each(services)(
		"%s scripts select every test file and filter unit and integration tests by glossary boundary tag",
		async (service) => {
			const root = path.join(repository, "apps", service);
			const manifest = JSON.parse(
				await readFile(path.join(root, "package.json"), "utf8"),
			);
			const files = await testFiles(root);
			const sourceFiles = (
				await readdir(path.join(root, "src"), { recursive: true })
			)
				.filter(
					(file) => /\.m?ts$/.test(file) && !/\.(?:d|test)\.m?ts$/.test(file),
				)
				.map((file) => path.join("src", file));
			const coveragePolicies = [];
			for (const [script, tagsFilter, reports] of [
				["test", undefined, "coverage/all"],
				["test:unit", ["boundary/unit"], "coverage/unit"],
				["test:integration", ["boundary/integration"], "coverage/integration"],
			] as const) {
				const runner = await createVitest({
					...parseCLI(manifest.scripts[script]).options,
					root,
					watch: false,
				});
				try {
					expect(runner.config.tagsFilter).toEqual(tagsFilter);
					expect(
						runner.config.reporters.some(
							(reporter) => reporter?.constructor?.name === "TestTagPolicy",
						),
						"the policy keeps unclassified tests from leaving every selection",
					).toBe(true);
					expect(runner.config.coverage.enabled).toBe(true);
					expect(
						path.resolve(root, runner.config.coverage.reportsDirectory),
					).toBe(path.join(root, reports));
					const specifications = await runner.globTestSpecifications();
					expect(
						specifications
							.map((specification) =>
								path.relative(root, specification.moduleId),
							)
							.sort(),
					).toEqual(files);
					const sourceIncludes = [...(runner.config.coverage.include ?? [])];
					expect(
						sourceFiles.filter(
							(file) =>
								!sourceIncludes.some((pattern) =>
									path.matchesGlob(emitted(file), pattern),
								),
						),
						"coverage includes every production TypeScript source",
					).toEqual([]);
					coveragePolicies.push({
						include: sourceIncludes,
						// Vitest appends test/config paths outside the source inclusion to each selection.
						exclude: runner.config.coverage.exclude.filter(
							(pattern) =>
								!pattern.startsWith("dist/compiled/test/") &&
								!pattern.startsWith("vitest."),
						),
						thresholds: runner.config.coverage.thresholds,
						reporter: runner.config.coverage.reporter,
					});
				} finally {
					await runner.close();
				}
			}
			expect(coveragePolicies[1]).toEqual(coveragePolicies[0]);
			expect(coveragePolicies[2]).toEqual(coveragePolicies[0]);
		},
	);

	test.each([
		{ workspace: "apps/asset", tagsFilter: ["boundary/unit"] },
		{ workspace: "apps/color-extractor", tagsFilter: ["boundary/unit"] },
		{ workspace: "apps/factory", tagsFilter: ["boundary/unit"] },
		{ workspace: "apps/gateway", tagsFilter: ["boundary/unit"] },
		{ workspace: "apps/ingestor", tagsFilter: ["boundary/unit"] },
		{ workspace: "apps/tags", tagsFilter: ["boundary/unit"] },
		{ workspace: "apps/user", tagsFilter: ["boundary/unit"] },
		{ workspace: "apps/variant-generator", tagsFilter: ["boundary/unit"] },
		{ workspace: "packages/auth", tagsFilter: ["boundary/unit"] },
		// Its mutation suite deliberately keeps the Git-backed integration tests.
		{ workspace: "packages/crap-typescript-core", tagsFilter: undefined },
		{ workspace: "packages/events", tagsFilter: ["boundary/unit"] },
		{ workspace: "packages/profile-markdown", tagsFilter: ["boundary/unit"] },
	])(
		"$workspace mutation runner selects source tests without coverage",
		async ({ workspace, tagsFilter }) => {
			const root = path.join(repository, workspace);
			const manifest = JSON.parse(
				await readFile(path.join(root, "mutation.config.json"), "utf8"),
			);
			const runner = await createVitest({
				root,
				config: path.join(root, manifest.suites.unit.vitest.configFile),
				watch: false,
			});
			try {
				const specifications = await runner.globTestSpecifications();
				expect(specifications.length).toBeGreaterThan(0);
				expect(
					specifications.every(({ moduleId }) =>
						/\.test\.tsx?$/.test(moduleId),
					),
				).toBe(true);
				expect(runner.config.coverage.enabled).toBe(false);
				expect(
					runner.projects.map((project) => project.config.tagsFilter),
				).toEqual(runner.projects.map(() => tagsFilter));
			} finally {
				await runner.close();
			}
		},
	);

	test.each(["asset", "user"])(
		"%s complete suite schedules both boundaries in one project",
		async (service) => {
			const root = path.join(repository, "apps", service);
			const manifest = JSON.parse(
				await readFile(path.join(root, "package.json"), "utf8"),
			);
			const runner = await createVitest({
				...parseCLI(manifest.scripts.test).options,
				root,
				watch: false,
			});
			try {
				const specifications = await runner.globTestSpecifications();
				expect(
					new Set(specifications.map((specification) => specification.project))
						.size,
				).toBe(1);
			} finally {
				await runner.close();
			}
		},
	);

	test.each(services)(
		"%s selects a new test file in every selection without a config edit",
		async (service) => {
			const root = await mkdtemp(
				path.join(tmpdir(), "wallpaperdb-test-selection-"),
			);
			try {
				await mkdir(path.join(root, "dist/compiled/test/new-capability"), {
					recursive: true,
				});
				const added = emitted("test/new-capability/behavior.test.ts");
				await writeFile(path.join(root, added), "");
				const workspace = path.join(repository, "apps", service);
				const manifest = JSON.parse(
					await readFile(path.join(workspace, "package.json"), "utf8"),
				);
				for (const selection of ["unit", "integration"]) {
					const { options } = parseCLI(manifest.scripts[`test:${selection}`]);
					const runner = await createVitest({
						...options,
						config: path.resolve(
							workspace,
							options.config || "vitest.config.ts",
						),
						root,
						watch: false,
					});
					try {
						const specifications = await runner.globTestSpecifications();
						expect(
							specifications.map((specification) =>
								path.relative(root, specification.moduleId),
							),
						).toContain(added);
					} finally {
						await runner.close();
					}
				}
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);
});
