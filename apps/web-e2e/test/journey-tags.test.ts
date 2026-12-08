import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { testTagViolations } from "@wallpaperdb/vitest-config";
import { describe, expect, it } from "vitest";

import { serviceCompositionTests } from "./helpers/tags.ts";

interface ListedSpec {
  title: string;
  file: string;
  line: number;
  tags: string[];
}

interface ListedSuite {
  specs?: ListedSpec[];
  suites?: ListedSuite[];
}

function specsOf(suites: readonly ListedSuite[] = []): ListedSpec[] {
  return suites.flatMap((suite) => [
    ...(suite.specs ?? []),
    ...specsOf(suite.suites),
  ]);
}

// classification/uncertain: service-composition/integration — a repository policy check over Playwright --list output composes no service; would detail/unit or a tooling classification fit better?
describe("Playwright journey classification", serviceCompositionTests, () => {
  it("gives every listed Playwright test a valid TESTING_GLOSSARY.md classification", () => {
    const cli = fileURLToPath(import.meta.resolve("@playwright/test/cli"));
    const result = spawnSync(
      process.execPath,
      [
        cli,
        "test",
        "--config",
        "playwright.config.ts",
        "--list",
        "--reporter=json",
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as {
      errors: unknown[];
      suites: ListedSuite[];
    };
    expect(report.errors).toEqual([]);

    const manifest = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ) as { scripts: Record<string, string> };
    const selected = /--grep @(\S+)/.exec(manifest.scripts["test:e2e"])?.[1];
    expect(selected, "test:e2e selects journeys by boundary tag").toBe(
      "boundary/e2e",
    );

    const specs = specsOf(report.suites);
    expect(specs.length).toBeGreaterThan(0);
    const violations = specs.flatMap(({ file, line, title, tags }) => {
      // Playwright requires an @ prefix on tags; the glossary names omit it.
      const glossaryTags = tags.map((tag) => tag.replace(/^@/, ""));
      const problems = [
        ...testTagViolations(glossaryTags),
        // A journey outside the test:e2e grep would never run.
        ...(selected && glossaryTags.includes(selected)
          ? []
          : [`not selected by test:e2e: missing ${selected}`]),
      ];
      return problems.length
        ? [`${file}:${line} > ${title}: ${problems.join("; ")}`]
        : [];
    });
    expect(violations).toEqual([]);
  });
});
