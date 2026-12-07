import { spawnSync } from "node:child_process";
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

    const specs = specsOf(report.suites);
    expect(specs.length).toBeGreaterThan(0);
    const violations = specs.flatMap(({ file, line, title, tags }) => {
      // Playwright requires an @ prefix on tags; the glossary names omit it.
      const glossaryTags = tags.map((tag) => tag.replace(/^@/, ""));
      const problems = testTagViolations(glossaryTags);
      // test:e2e greps @boundary/e2e, so any other boundary would never run.
      if (!glossaryTags.includes("boundary/e2e"))
        problems.push("not selected by test:e2e: missing boundary/e2e");
      return problems.length
        ? [`${file}:${line} > ${title}: ${problems.join("; ")}`]
        : [];
    });
    expect(violations).toEqual([]);
  });
});
